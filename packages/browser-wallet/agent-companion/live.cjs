// Companion for real payments on Mainnet or Testnet. Node 22.16 or newer, no dependencies.
// The build bundles this into one file, agent-companion.cjs. An agent runs it:
//   node agent-companion.cjs setup --agent <name> --extension <id>
//   node agent-companion.cjs wait              until the owner approves in the wallet
//   node agent-companion.cjs call <tool> <json>
// Agents start "mcp" and the browser starts the native host. Both start the service when needed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runtime } = require('./runtime.cjs');
const { service } = require('./live-service.cjs');
const { requireThat } = require('./policy.cjs');
const name = 'com.concordium.agent_wallet';
const directory = '.concordium-agent-wallet';
const byId = (method, description) => ({
    name: method,
    description,
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', maxLength: 40 } },
        required: ['id'],
    },
});
const tools = [
    {
        name: 'get_budget',
        description:
            'Read the network, your Agent ID, the assets with their decimals, the remaining limits and the network fee. ' +
            'largestPaymentNow is the most that fits with its fee. Call this before proposing a payment.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    },
    {
        name: 'propose_payment',
        description:
            'Ask the wallet for a REAL payment. The owner approves it in the wallet. If the owner turned on automatic ' +
            'payments, the wallet pays within the limits without asking, so propose only what the owner wants to buy. ' +
            'Amount in atomic units, so 1 CCD is "1000000". Reuse the same order ID when retrying the same purchase.',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                order: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
                origin: { type: 'string', maxLength: 255, description: 'HTTPS origin of the merchant' },
                payTo: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{50}$', description: 'Concordium account' },
                asset: { type: 'string', maxLength: 128, description: 'CCD or a protocol-level token ID' },
                amount: { type: 'string', pattern: '^[1-9][0-9]{0,19}$' },
            },
            required: ['order', 'origin', 'payTo', 'asset', 'amount'],
        },
    },
    byId(
        'payment_status',
        'Read an order. Only "finalized" means paid. "submitted" is not final. Never pay again while an order is pending, approved or submitted.'
    ),
    byId('cancel_proposal', 'Withdraw a proposal that has not been approved or paid yet.'),
];
const hints = {
    not_paired:
        'Ask the owner to open the Concordium wallet in the browser, select the robot icon and approve the connection. Then try again.',
    inactive: 'The owner paused the agent. It can be resumed in the wallet.',
    expired: 'Access or this request has expired. The owner can renew access in the wallet with Edit limits.',
    over_limit:
        'This is above a limit set by the owner. Network fees count too. Do not split the payment. The owner can edit the limits.',
    network_fee_over_limit:
        'The amount fits, but the network fee takes this payment above a limit set by the owner. get_budget shows the fee ' +
        'and the largest payment that fits now. The owner can raise the daily limit, or wait until it starts again at 00:00 UTC.',
    recipient_blocked: 'The owner has not allowed this recipient.',
    review_pending: 'Another payment is still waiting for the owner. Resolve that one first.',
    blocked_by_sandbox:
        'Your app stopped this command in its sandbox. Ask the owner to let the same command run outside the sandbox. ' +
        'The MCP tools of concordium-agent-wallet are not affected. If you see them, get_budget tells you whether the wallet is connected.',
};
const blocked = ['EPERM', 'EACCES', 'EROFS'];
const windows = process.platform === 'win32';
const home = os.homedir();
const launcher = path.join(home, directory, windows ? 'agent-wallet.bat' : 'agent-wallet');
const hostFolders = {
    linux: [
        '.config/google-chrome',
        '.config/chromium',
        '.config/BraveSoftware/Brave-Browser',
        '.config/microsoft-edge',
    ],
    darwin: ['Google/Chrome', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge'].map(
        (f) => 'Library/Application Support/' + f
    ),
};
const registryKeys = ['Google\\Chrome', 'Chromium', 'BraveSoftware\\Brave-Browser', 'Microsoft\\Edge'];

/** Let the installed browsers start this file for one extension ID. They do not inherit a shell PATH, so pin this Node. */
function registerBrowsers(id, entry) {
    const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
    fs.writeFileSync(
        launcher,
        windows
            ? `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`
            : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(entry)} "$@"\n`,
        { mode: 0o700 }
    );
    fs.chmodSync(launcher, 0o700);
    const manifest = JSON.stringify(
        {
            name,
            description: 'Concordium agent wallet companion',
            path: launcher,
            type: 'stdio',
            allowed_origins: ['chrome-extension://' + id + '/'],
        },
        null,
        2
    );
    if (windows) {
        const file = path.join(path.dirname(launcher), name + '.json');
        fs.writeFileSync(file, manifest);
        for (const key of registryKeys) {
            const target = `HKCU\\Software\\${key}\\NativeMessagingHosts\\${name}`;
            const result = spawnSync('reg', ['add', target, '/ve', '/t', 'REG_SZ', '/d', file, '/f']);
            requireThat(result.status === 0, 'registry_write_failed');
        }
        return;
    }
    const folders = hostFolders[process.platform];
    requireThat(folders, 'unsupported_platform');
    const found = folders.filter((f) => fs.existsSync(path.join(home, f)));
    for (const folder of found.length ? found : folders.slice(0, 1)) {
        const hosts = path.join(home, folder, 'NativeMessagingHosts');
        fs.mkdirSync(hosts, { recursive: true });
        fs.writeFileSync(path.join(hosts, name + '.json'), manifest);
    }
}

const server = 'concordium-agent-wallet';
/** Change a settings file of another program. Keep everything else in it, and keep a copy of the original. */
function change(file, edit) {
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const after = edit(before);
    if (after === before) return file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (before) fs.copyFileSync(file, file + '.before-concordium');
    fs.writeFileSync(file, after);
    return file;
}
const jsonFile = (file, command) =>
    change(file, (text) => {
        let settings;
        try {
            settings = JSON.parse(text.trim() || '{}');
        } catch {
            throw new Error('unreadable_agent_settings');
        }
        const known = (v) => v && typeof v === 'object' && !Array.isArray(v);
        requireThat(known(settings) && known(settings.mcpServers ?? {}), 'unreadable_agent_settings');
        settings.mcpServers = { ...settings.mcpServers, [server]: command };
        return JSON.stringify(settings, null, 2) + '\n';
    });
const tomlFile = (file, { command, args }) =>
    change(file, (text) => {
        // A JSON string is also a valid TOML basic string.
        const table = `[mcp_servers.${server}]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
        const lines = text.split('\n');
        const at = lines.findIndex((l) => l.trim() === `[mcp_servers.${server}]`);
        if (at < 0) return (text.trim() ? text.trimEnd() + '\n\n' : '') + table;
        const rest = lines.slice(at + 1).findIndex((l) => l.trimStart().startsWith('['));
        const tail = rest < 0 ? '' : '\n' + lines.slice(at + 1 + rest).join('\n');
        return lines.slice(0, at).concat('').join('\n') + table + tail;
    });
const existing = (...files) => files.filter((f) => fs.existsSync(path.dirname(f)));
function claudeDesktop() {
    const file = 'claude_desktop_config.json';
    if (process.platform === 'darwin') return [path.join(home, 'Library/Application Support/Claude', file)];
    if (!windows) return [path.join(home, '.config/Claude', file)];
    // The Store package of Claude sees its own copy of the roaming folder.
    const packages = path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'Packages');
    const store = (fs.existsSync(packages) ? fs.readdirSync(packages) : [])
        .filter((f) => f.startsWith('Claude_'))
        .map((f) => path.join(packages, f, 'LocalCache/Roaming/Claude', file));
    return [
        path.join(process.env.APPDATA || path.join(home, 'AppData/Roaming'), 'Claude', file),
        ...existing(...store),
    ];
}
function claudeCode({ command, args }) {
    const run = (list) =>
        windows
            ? spawnSync(['claude', ...list].map((a) => `"${a}"`).join(' '), { shell: true, encoding: 'utf8' })
            : spawnSync('claude', list, { encoding: 'utf8' });
    run(['mcp', 'remove', '--scope', 'user', server]);
    requireThat(
        run(['mcp', 'add', '--scope', 'user', server, '--', command, ...args]).status === 0,
        'claude_not_found'
    );
    return ['Claude Code user settings'];
}
const codexHome = () => process.env.CODEX_HOME || path.join(home, '.codex');
const agents = {
    'claude-desktop': ['Claude', (c) => claudeDesktop().map((f) => jsonFile(f, c))],
    'claude-code': ['Claude Code', claudeCode],
    chatgpt: ['ChatGPT', (c) => [tomlFile(path.join(codexHome(), 'config.toml'), c)]],
    codex: ['Codex', (c) => [tomlFile(path.join(codexHome(), 'config.toml'), c)]],
    antigravity: [
        'Antigravity',
        (c) =>
            [
                path.join(home, '.gemini/config/mcp_config.json'),
                ...existing(path.join(home, '.gemini/antigravity/mcp_config.json')),
            ].map((f) => jsonFile(f, c)),
    ],
    cursor: ['Cursor', (c) => [jsonFile(path.join(home, '.cursor/mcp.json'), c)]],
    other: ['Local agent', () => []],
};

async function cli(source) {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 16)) {
        console.error('Node 22.16 or newer is required. This is ' + process.version + '.');
        process.exitCode = 1;
        return;
    }
    // The bundle installs itself in the home folder, so the download can be deleted. A checkout runs in place.
    const bundled = !fs.existsSync(path.join(path.dirname(source), 'live-service.cjs'));
    const entry = bundled ? path.join(home, directory, 'agent-companion.cjs') : source;
    const { main, call, connect } = runtime({
        directory,
        pipeName: server,
        name,
        description: 'Concordium agent wallet companion',
        server: { name: server, version: '0.3.0' },
        instructions:
            'Real payments. The owner approves each one in the Concordium wallet, or allowed automatic payments within limits. Never ask for a seed phrase, passcode or private key.',
        banner: 'LIVE payments. The wallet signs them, after your approval or within the automatic limits you set.',
        host: launcher,
        tools,
        service,
        entry,
        hints,
    });
    const [mode, ...rest] = process.argv.slice(2);

    async function setup() {
        const options = Object.fromEntries(
            rest.flatMap((v, i) => (v.startsWith('--') ? [[v.slice(2), rest[i + 1]]] : []))
        );
        const id = options.extension;
        requireThat(typeof id === 'string' && /^[a-p]{32}$/.test(id), 'invalid_extension_id');
        requireThat(Object.hasOwn(agents, options.agent ?? ''), 'unknown_agent');
        const [label, register] = agents[options.agent];
        fs.mkdirSync(path.dirname(launcher), { recursive: true, mode: 0o700 });
        // Replace a running service of an earlier version.
        await connect({ role: 'agent', op: 'shutdown', args: {} }).catch(() => undefined);
        if (bundled && path.resolve(source) !== entry) fs.copyFileSync(source, entry);
        registerBrowsers(id, entry);
        const command = { command: process.execPath, args: [entry, 'mcp'] };
        let changed = [];
        let manual = options.agent === 'other';
        try {
            changed = register(command);
        } catch (e) {
            manual = true;
            console.log(`Could not change the settings of ${label} (${e.message}). Add the server by hand.`);
        }
        const { result, error } = await call({ role: 'agent', op: 'connect', args: { app: label } });
        requireThat(!error, error);
        console.log(`Installed: ${entry}`);
        for (const file of changed) console.log(`Added the MCP server "${server}" to: ${file}`);
        if (manual) console.log('MCP settings:\n' + JSON.stringify({ mcpServers: { [server]: command } }, null, 2));
        console.log(
            result.connected
                ? 'The wallet is already connected.'
                : 'Next: the owner opens the wallet, selects the robot icon and approves the connection.'
        );
        console.log(`Then run: "${process.execPath}" "${entry}" wait`);
    }
    async function wait() {
        // Shorter than the command time limit of common agents.
        for (const end = Date.now() + 90000; Date.now() < end; ) {
            const { result, error } = await call({ role: 'agent', op: 'get_budget', args: {} });
            if (result) {
                console.log('Connected.\n' + JSON.stringify(result, null, 2));
                return;
            }
            requireThat(error === 'not_paired', error);
            await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        console.log('Still waiting for the owner to approve in the wallet. Run this command again.');
        process.exitCode = 2;
    }
    async function tool() {
        requireThat(
            tools.some((t) => t.name === rest[0]),
            'unknown_tool'
        );
        const { result, error } = await call({ role: 'agent', op: rest[0], args: JSON.parse(rest[1] || '{}') });
        console.log(JSON.stringify(error ? { error, hint: hints[error] } : result, null, 2));
        if (error) process.exitCode = 1;
    }
    if (!mode || mode === 'help') {
        console.log(
            `Usage: setup --agent <${Object.keys(agents).join('|')}> --extension <id> | wait | call <tool> <json> | mcp`
        );
        return;
    }
    const commands = { setup, wait, call: tool };
    try {
        await (Object.hasOwn(commands, mode) ? commands[mode]() : main(mode, ...rest));
    } catch (e) {
        let code = blocked.includes(e.code) ? 'blocked_by_sandbox' : 'companion_unavailable';
        if (/^[a-z_]{1,48}$/.test(e.message)) code = e.message;
        console.error(code + (e.code ? ` (${e.code})` : '') + (hints[code] ? '\n' + hints[code] : ''));
        process.exitCode = 1;
    }
}
module.exports = { cli, tools };
