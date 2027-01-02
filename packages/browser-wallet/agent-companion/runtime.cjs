// Transport shared by the offline review (local.cjs) and the live companion (live.cjs).
// Chrome and the MCP client start separate, short-lived transports. The independent service
// owns the policy journal. It never takes a wallet key.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { requireThat } = require('./policy.cjs');
const windows = process.platform === 'win32';
const limit = 32768;
function base58(bytes) {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    let value = BigInt('0x' + bytes.toString('hex')),
        output = '';
    while (value) {
        output = alphabet[Number(value % 58n)] + output;
        value /= 58n;
    }
    return output;
}
function runtime({
    directory,
    pipeName,
    name,
    description,
    server: serverInfo,
    instructions,
    banner,
    tools,
    service,
    host,
    entry,
    hints = {},
}) {
    const home = path.join(os.homedir(), directory);
    const pipe = windows
        ? '\\\\.\\pipe\\' + pipeName + '-' + crypto.createHash('sha256').update(home).digest('hex').slice(0, 24)
        : path.join(home, 'agent.sock');
    const keyPath = path.join(home, 'client.pem');
    function identity() {
        const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath));
        const publicKey = crypto.createPublicKey(privateKey);
        const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
        return { privateKey, publicKey, did: 'did:key:z' + base58(Buffer.concat([Buffer.from([237, 1]), raw])) };
    }
    function safeError(error) {
        return /^[a-z_]{1,48}$/.test(error.message) ? error.message : 'companion_unavailable';
    }
    function journal() {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(path.join(home, 'orders.sqlite'));
        // Hold the file for the life of this process. A second service must never become a second writer.
        db.exec(
            'PRAGMA busy_timeout=2000; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY, value TEXT NOT NULL)'
        );
        const read = db.prepare('SELECT value FROM journal WHERE id=1');
        const write = db.prepare('INSERT OR REPLACE INTO journal VALUES (1,?)');
        return {
            exclusive: true,
            load: () => JSON.parse(read.get()?.value || 'null'),
            save: (s) => write.run(JSON.stringify(s)),
        };
    }
    function start(open = journal) {
        if (!windows) process.umask(0o077);
        fs.mkdirSync(home, { recursive: true, mode: 0o700 });
        const stats = fs.lstatSync(home);
        requireThat(
            stats.isDirectory() && (windows || (!(stats.mode & 0o077) && stats.uid === process.getuid())),
            'private_directory_required'
        );
        if (!fs.existsSync(keyPath)) {
            const key = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
            fs.writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
        }
        const { publicKey, did } = identity();
        let store;
        try {
            store = open();
        } catch {
            throw new Error('already_running');
        }
        // Only the holder of the journal gets here, so a socket left by a crash belongs to nobody.
        if (store.exclusive && !windows) fs.rmSync(pipe, { force: true });
        const server = net.createServer();
        server.on('error', () => {
            console.error('Local service unavailable or already running.');
            process.exitCode = 1;
        });
        server.listen(pipe, () => {
            const shutdown = () => server.close(() => process.exit(0));
            process.once('SIGTERM', shutdown);
            process.once('SIGINT', shutdown);
            const app = service({ client: did, load: store.load, save: store.save });
            console.error(banner + (app.pin ? ' Enter this once in the wallet within five minutes: ' + app.pin : ''));
            console.error('Local MCP client: ' + did);
            console.error('Press Ctrl+C to stop all sessions.');
            server.on('connection', (socket) => {
                socket.setTimeout(10000, () => socket.destroy());
                socket.on('error', () => socket.destroy());
                const nonce = crypto.randomBytes(32).toString('hex');
                socket.write(nonce + '\n');
                let input = '',
                    used = false;
                socket.setEncoding('utf8');
                socket.on('data', async (chunk) => {
                    if (used) return;
                    input += chunk;
                    if (input.length > limit) {
                        socket.destroy();
                        return;
                    }
                    if (!input.includes('\n')) return;
                    used = true;
                    try {
                        const { request, proof } = JSON.parse(input);
                        if (request.role === 'agent') {
                            requireThat(
                                crypto.verify(
                                    null,
                                    Buffer.from(nonce + JSON.stringify(request)),
                                    publicKey,
                                    Buffer.from(proof, 'base64')
                                ),
                                'invalid_client'
                            );
                        }
                        // Lets a new version replace a running one. State is already on disk.
                        if (entry && request.role === 'agent' && request.op === 'shutdown') {
                            socket.end(JSON.stringify({ result: {} }), shutdown);
                            return;
                        }
                        const result = await app.dispatch(request);
                        socket.end(JSON.stringify({ result }));
                    } catch (e) {
                        socket.end(JSON.stringify({ error: safeError(e) }));
                    }
                });
            });
        });
    }
    function connect(request) {
        return new Promise((resolve, reject) => {
            const socket = net.connect(pipe);
            socket.setEncoding('utf8');
            socket.setTimeout(20000, () => socket.destroy(new Error('timeout')));
            let input = '',
                sent = false;
            socket.on('error', reject);
            socket.on('data', (chunk) => {
                input += chunk;
                if (input.length > 128 * 1024) {
                    socket.destroy(new Error('response_limit'));
                    return;
                }
                if (!sent && input.includes('\n')) {
                    try {
                        const nonce = input.trim();
                        requireThat(/^[a-f0-9]{64}$/.test(nonce), 'invalid_challenge');
                        sent = true;
                        input = '';
                        const proof =
                            request.role === 'agent'
                                ? crypto
                                      .sign(null, Buffer.from(nonce + JSON.stringify(request)), identity().privateKey)
                                      .toString('base64')
                                : undefined;
                        socket.write(JSON.stringify({ request, proof }) + '\n');
                    } catch (e) {
                        socket.destroy(e);
                    }
                }
            });
            socket.on('end', () => {
                try {
                    resolve(JSON.parse(input));
                } catch {
                    reject(new Error('companion_unavailable'));
                }
            });
        });
    }
    /** Start the service when nothing answers. It outlives the agent and the browser that needed it. */
    async function call(request) {
        const offline = (e) => ['ENOENT', 'ECONNREFUSED'].includes(e.code);
        try {
            return await connect(request);
        } catch (e) {
            if (!entry || !offline(e)) throw e;
        }
        const log = fs.openSync(path.join(home, 'companion.log'), 'a', 0o600);
        spawn(process.execPath, [entry, 'start'], {
            cwd: home,
            detached: true,
            stdio: ['ignore', 'ignore', log],
            windowsHide: true,
        }).unref();
        fs.closeSync(log);
        for (let i = 0; ; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            try {
                return await connect(request);
            } catch (e) {
                if (i >= 80 || !offline(e)) throw e;
            }
        }
    }
    async function mcp() {
        let active = false,
            initialized = false;
        const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
        async function line(raw) {
            let id = null;
            try {
                const msg = JSON.parse(raw);
                id = msg.id ?? null;
                const { method, params } = msg;
                requireThat(msg.jsonrpc === '2.0' && typeof method === 'string', 'invalid_request');
                if (id === null) {
                    if (method === 'notifications/initialized' && initialized) active = true;
                    return;
                }
                const ok = (result) => out({ jsonrpc: '2.0', id, result });
                if (method === 'ping') return ok({});
                if (method === 'initialize' && !initialized) {
                    initialized = true;
                    const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
                    return ok({
                        protocolVersion: supported.includes(params?.protocolVersion)
                            ? params.protocolVersion
                            : supported.at(-1),
                        serverInfo,
                        capabilities: { tools: {} },
                        instructions,
                    });
                }
                requireThat(active, 'initialize_first');
                if (method === 'tools/list') return ok({ tools });
                if (method !== 'tools/call')
                    return out({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } });
                requireThat(
                    tools.some((t) => t.name === params?.name),
                    'unknown_tool'
                );
                try {
                    const { result, error } = await call({ role: 'agent', op: params.name, args: params.arguments });
                    return ok({
                        isError: Boolean(error),
                        content: [
                            { type: 'text', text: JSON.stringify(error ? { error, hint: hints[error] } : result) },
                        ],
                    });
                } catch {
                    return ok({ isError: true, content: [{ type: 'text', text: 'Local companion unavailable' }] });
                }
            } catch (e) {
                out({
                    jsonrpc: '2.0',
                    id,
                    error: { code: e instanceof SyntaxError ? -32700 : -32602, message: safeError(e) },
                });
            }
        }
        let pending = '';
        process.stdin.setEncoding('utf8');
        for await (const chunk of process.stdin) {
            pending += chunk;
            let i = pending.indexOf('\n');
            while (i >= 0) {
                requireThat(i <= limit, 'message_limit');
                await line(pending.slice(0, i));
                pending = pending.slice(i + 1);
                i = pending.indexOf('\n');
            }
            requireThat(pending.length <= limit, 'message_limit');
        }
    }
    async function native(origin) {
        requireThat(/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin), 'invalid_origin');
        let data = Buffer.alloc(0);
        for await (const chunk of process.stdin) {
            data = Buffer.concat([data, chunk]);
            // The browser closes the input after one message, or keeps it open for a wallet that pays automatically.
            while (data.length >= 4 && data.length >= data.readUInt32LE() + 4) {
                const size = data.readUInt32LE();
                requireThat(size <= limit, 'invalid_frame');
                const frame = data.subarray(4, size + 4);
                data = data.subarray(size + 4);
                let response;
                try {
                    const { op, args, auth } = JSON.parse(frame.toString('utf8'));
                    response = await call({ role: 'wallet', op, args, auth });
                } catch {
                    response = { error: 'companion_unavailable' };
                }
                const payload = Buffer.from(JSON.stringify(response)),
                    prefix = Buffer.alloc(4);
                prefix.writeUInt32LE(payload.length);
                process.stdout.write(Buffer.concat([prefix, payload]));
            }
            requireThat(data.length < 4 || data.readUInt32LE() <= limit, 'invalid_frame');
        }
    }
    async function main(mode, arg) {
        if (!windows) process.umask(0o077);
        if (mode === 'start') return start();
        if (mode === 'mcp') return mcp();
        if (mode === 'manifest') {
            requireThat(/^[a-p]{32}$/.test(arg), 'invalid_id');
            console.log(
                JSON.stringify(
                    {
                        name,
                        description,
                        path: host,
                        type: 'stdio',
                        allowed_origins: ['chrome-extension://' + arg + '/'],
                    },
                    null,
                    2
                )
            );
            return;
        }
        return native(mode);
    }
    function run() {
        main(...process.argv.slice(2)).catch((e) => {
            console.error(safeError(e));
            process.exitCode = 1;
        });
    }
    return { start, main, run, call, connect, home };
}
module.exports = { runtime };
