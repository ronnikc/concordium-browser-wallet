// Checks for the live companion. The last section installs the bundle in a disposable home on Node 22.16+.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { service } = require('./live-service.cjs');
const { address, sameAccount } = require('./live-policy.cjs');
const testnet = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const payer = '4inf4g36xDEQmjxDbbkqeHD2HNg9v7dohXUDH5S9en4Th53kxm';
const shop = '3ybJ66spZ2xdWF3avgxQb2meouYa7mpvMWNPmUnczU8FoF8cGB';
const tx = 'ab'.repeat(32);
const block = 'cd'.repeat(32);
const caps = { decimals: 6, per: '3000000', daily: '5000000', total: '8000000', count: 5 };
const profile = {
    name: 'Agent',
    payer,
    network: testnet,
    client: 'did:key:zTest',
    rules: { assets: { CCD: caps, EURX: { ...caps, decimals: 2 } }, recipients: [shop], expires: 0 },
};
const order = { order: 'one', origin: 'https://shop.example', payTo: shop, asset: 'CCD', amount: '2000000' };

async function main() {
    assert.equal(address(payer).length, 64);
    assert(!sameAccount(payer, shop));
    for (const bad of [payer.slice(0, -1), payer.slice(0, -1) + 'n', '', null, '0'.repeat(50)])
        assert.throws(() => address(bad), /invalid_address/);

    let time = Date.parse('2026-01-01T12:00:00Z');
    let disk = null;
    let broken = false;
    const open = () =>
        service({
            client: profile.client,
            now: () => time,
            load: () => JSON.parse(disk),
            save: (s) => {
                if (broken) throw new Error('disk');
                disk = JSON.stringify(s);
            },
        });
    let app = open();
    let auth;
    let epoch;
    const agent = (op, args = {}) => app.dispatch({ role: 'agent', op, args });
    const wallet = async (op, args = {}) => {
        const bound = ['configure', 'claim', 'signed', 'decline', 'revoke'].includes(op);
        const r = await app.dispatch({ role: 'wallet', op, auth, args: bound ? { epoch, ...args } : args });
        epoch = r.epoch;
        return r;
    };
    const pair = async () => {
        const r = await app.dispatch({ role: 'wallet', op: 'pair', args: {} });
        ({ auth, epoch } = r);
        return r;
    };
    const status = async (id) => (await agent('payment_status', { id })).status;
    const pay = async (id, extra = {}, fee = '0') => {
        await wallet('claim', { id, fee });
        return wallet('signed', { id, hash: tx, expiry: time + 600000, ...extra });
    };
    const spent = async (a = 'CCD') => (await wallet('status')).books[a].spent;

    // Nothing works before the owner approves, and an agent can never use a wallet operation.
    const hello = () => app.dispatch({ role: 'wallet', op: 'hello' });
    await assert.rejects(agent('propose_payment', order), /not_paired/);
    assert.deepEqual(await hello(), { client: profile.client, requested: null, connected: false });
    await assert.rejects(agent('connect', { app: '<b>' }), /invalid_name/);
    assert.deepEqual(await agent('connect', { app: 'Claude' }), { connected: false });
    assert.equal((await hello()).requested, 'Claude');
    for (const wrong of [undefined, '', 'ab'.repeat(32)])
        await assert.rejects(app.dispatch({ role: 'wallet', op: 'status', auth: wrong }), /unpaired/);
    await pair();
    assert(!disk.includes(auth), 'the credential must not be stored');
    await assert.rejects(agent('get_budget'), /not_paired/);
    for (const change of [
        { network: 'ff'.repeat(32) },
        { client: 'other' },
        { payer: 'bad' },
        { extra: 1 },
        { rules: { ...profile.rules, assets: {} } },
        { rules: { ...profile.rules, recipients: [] } },
        { rules: { ...profile.rules, recipients: [payer] } },
        { rules: { ...profile.rules, assets: { CCD: { ...caps, decimals: 2 } } } },
        { rules: { ...profile.rules, assets: { CCD: { ...caps, per: '9000000' } } } },
        { rules: { ...profile.rules, assets: { __proto__x: caps } } },
    ])
        await assert.rejects(wallet('configure', { profile: { ...profile, ...change } }));
    await wallet('configure', { profile });
    for (const op of ['claim', 'signed', 'settle', 'configure', 'release', 'lock', 'revoke', 'status'])
        await assert.rejects(agent(op, { id: 'x' }));

    // Proposals: exact fields, limits, recipient, idempotency.
    for (const [change, code] of [
        [{ amount: '3000001' }, /over_limit/],
        [{ amount: '0' }, /invalid_units/],
        [{ amount: '1.5' }, /invalid_units/],
        [{ amount: 2000000 }, /invalid_units/],
        [{ payTo: payer }, /invalid_address/],
        [{ asset: 'constructor' }, /unsupported_asset/],
        [{ asset: '__proto__' }, /unsupported_asset/],
        [{ origin: 'http://shop.example' }, /invalid_merchant/],
        [{ memo: 'x' }, /invalid_input/],
    ])
        await assert.rejects(agent('propose_payment', { ...order, ...change }), code);
    const first = await agent('propose_payment', order);
    assert.equal(first.status, 'pending');
    assert.equal(first.simulation, false);
    assert.equal(first.network, 'testnet');
    assert.equal((await agent('propose_payment', order)).id, first.id);
    await assert.rejects(agent('propose_payment', { ...order, amount: '1' }), /order_conflict/);
    await assert.rejects(agent('propose_payment', { ...order, order: 'two' }), /review_pending/);

    // Reserve, record the hash, then settle only from a chain result.
    await assert.rejects(wallet('signed', { id: first.id, hash: tx, expiry: time + 1 }), /already_handled/);
    await wallet('claim', { id: first.id, fee: '0' });
    assert.equal(await spent(), '2000000');
    await assert.rejects(wallet('claim', { id: first.id, fee: '0' }), /already_handled/);
    await assert.rejects(agent('cancel_proposal', { id: first.id }), /already_handled/);
    await assert.rejects(wallet('settle', { id: first.id, outcome: 'finalized', block }), /already_handled/);
    await wallet('signed', { id: first.id, hash: tx, expiry: time + 600000 });
    await assert.rejects(wallet('release', { id: first.id }), /already_handled/);
    await assert.rejects(wallet('settle', { id: first.id, outcome: 'finalized', block: null }), /invalid_block/);
    await assert.rejects(wallet('settle', { id: first.id, outcome: 'paid', block }), /invalid_outcome/);
    await wallet('settle', { id: first.id, outcome: 'finalized', block });
    const paid = await agent('payment_status', { id: first.id });
    assert.deepEqual([paid.status, paid.transaction, paid.block], ['finalized', tx, block]);
    assert.equal((await agent('propose_payment', order)).status, 'finalized');

    // A rejected or never included payment returns its reservation. An unsigned one can be released.
    const second = await agent('propose_payment', { ...order, order: 'two' });
    await pay(second.id);
    await wallet('settle', { id: second.id, outcome: 'rejected', block });
    assert.equal(await spent(), '2000000');
    const third = await agent('propose_payment', { ...order, order: 'three' });
    await wallet('claim', { id: third.id, fee: '0' });
    await wallet('release', { id: third.id });
    assert.equal(await status(third.id), 'failed');
    await assert.rejects(wallet('signed', { id: third.id, hash: tx, expiry: time + 1 }), /already_handled/);
    assert.equal(await spent(), '2000000');

    // A pause between approval and signing must stop the broadcast.
    const fourth = await agent('propose_payment', { ...order, order: 'four' });
    await wallet('claim', { id: fourth.id, fee: '0' });
    await wallet('lock');
    await assert.rejects(wallet('signed', { id: fourth.id, hash: tx, expiry: time + 1 }), /already_handled/);
    await wallet('release', { id: fourth.id });
    await assert.rejects(agent('propose_payment', { ...order, order: 'five' }), /inactive/);
    await wallet('configure', { profile });

    // The connection, the limits, an open request and a sent payment all survive a restart.
    const open5 = await agent('propose_payment', { ...order, order: 'open' });
    app = open();
    await wallet('status');
    assert.equal(await status(open5.id), 'pending');
    await wallet('decline', { id: open5.id });
    const sixth = await agent('propose_payment', { ...order, order: 'six' });
    await pay(sixth.id);
    app = open();
    assert.equal((await wallet('status')).orders.find((o) => o.id === sixth.id).status, 'submitted');
    // Another wallet that connects gets no permissions, and locks out the first one.
    const first5 = auth;
    assert.equal((await pair()).grant, null);
    await assert.rejects(app.dispatch({ role: 'wallet', op: 'status', auth: first5 }), /unpaired/);
    await assert.rejects(agent('get_budget'), /not_paired/);
    await wallet('configure', { profile });
    assert.equal(await status(sixth.id), 'submitted');
    await wallet('settle', { id: sixth.id, outcome: 'finalized', block });
    assert.equal(await spent(), '4000000');

    // The public registry record reaches the agent, and nothing else fits into it.
    const agentId = { token: '6283', contract: '<10082,0>', owner: shop };
    await wallet('configure', { profile: { ...profile, agentId } });
    assert.deepEqual((await agent('get_budget')).agentId, agentId);
    for (const bad of [{ ...agentId, token: 'x' }, { ...agentId, note: 'hi' }, { ...agentId, owner: 'x' }, null])
        await assert.rejects(wallet('configure', { profile: { ...profile, agentId: bad } }), /invalid_/);
    await wallet('configure', { profile });
    assert.equal((await agent('get_budget')).agentId, undefined);

    // Daily, lifetime and count limits, including the UTC rollover and edits.
    await wallet('configure', { profile });
    await assert.rejects(agent('propose_payment', { ...order, order: 'seven' }), /over_limit/);
    assert.equal((await agent('get_budget')).assets[0].leftToday, '1000000');
    time += 86400000;
    const eighth = await agent('propose_payment', { ...order, order: 'eight' });
    await wallet('decline', { id: eighth.id });
    assert.equal(await status(eighth.id), 'declined');
    const ninth = await agent('propose_payment', { ...order, order: 'nine' });
    time += 600001;
    await assert.rejects(wallet('claim', { id: ninth.id, fee: '0' }), /already_handled/);
    assert.equal(await status(ninth.id), 'expired');
    const tenth = await agent('propose_payment', { ...order, order: 'ten', amount: '3000000' });
    await pay(tenth.id);
    await wallet('settle', { id: tenth.id, outcome: 'finalized', block });
    time += 86400000;
    await assert.rejects(agent('propose_payment', { ...order, order: 'eleven' }), /over_limit/);
    await wallet('configure', { profile });
    assert.equal(await spent(), '7000000');
    const token = await agent('propose_payment', { ...order, order: 'plt', asset: 'EURX', amount: '125' });
    assert.equal(token.decimals, 2);
    assert.equal((await agent('cancel_proposal', { id: token.id })).status, 'cancelled');

    // A stale window cannot act on a changed policy, and a disk failure stops everything.
    const old = epoch;
    await wallet('configure', { profile });
    epoch = old;
    await assert.rejects(wallet('configure', { profile }), /stale_review/);
    await wallet('status');
    const last = await agent('propose_payment', { ...order, order: 'disk', amount: '1' });
    broken = true;
    await assert.rejects(wallet('claim', { id: last.id, fee: '0' }), /storage_failure/);
    broken = false;
    await assert.rejects(wallet('status'), /storage_failure/);
    app = open();
    assert.equal(await spent(), '7000000');
    await wallet('configure', { profile });
    await wallet('revoke');
    assert.equal((await hello()).requested, null);
    await assert.rejects(agent('get_budget'), /not_paired/);
    assert.equal((await hello()).requested, 'Claude');

    // Automatic payments need an end date within a month.
    disk = null;
    app = open();
    await agent('connect', { app: 'Claude' });
    await pair();
    const day = 86400000;
    const allow = (change) => ({ ...profile, rules: { ...profile.rules, automatic: true, ...change } });
    for (const change of [{ expires: 0 }, { expires: time + 32 * day }, { expires: time + day, automatic: 'yes' }])
        await assert.rejects(wallet('configure', { profile: allow(change) }), /invalid_(automatic|policy)/);
    await wallet('configure', { profile: allow({ expires: time + day, recipients: null }) });
    await wallet('configure', { profile: allow({ expires: time + 7 * day }) });
    const mode = async () => (await agent('get_budget')).approval;
    const watch = () => app.dispatch({ role: 'wallet', op: 'watch', auth, args: {} });
    assert.match(await mode(), /are off now/);
    await assert.rejects(agent('watch'));
    await assert.rejects(app.dispatch({ role: 'wallet', op: 'watch', auth: 'x', args: {} }), /unpaired/);
    const written = disk;
    assert.deepEqual(await watch(), { epoch, paused: false, open: false });
    assert.equal(disk, written, 'watching must not write to disk');
    assert.match(await mode(), /without asking/);
    time += 6000;
    assert.match(await mode(), /are off now/);

    // The network fee counts, survives a rejected transaction and is returned when nothing was sent.
    const buy = (name, change = {}) => agent('propose_payment', { ...order, order: name, ...change });
    const today = async () => (await wallet('status')).books.CCD.today;
    const a1 = await buy('a1');
    assert.equal((await watch()).open, true);
    await assert.rejects(wallet('claim', { id: a1.id, fee: '3000001' }), /over_limit/);
    await assert.rejects(wallet('claim', { id: a1.id }), /invalid_input/);
    await assert.rejects(wallet('claim', { id: a1.id, fee: '-1' }), /invalid_units/);
    await assert.rejects(wallet('decline', { id: a1.id, reason: 'other' }), /invalid_reason/);
    await pay(a1.id, {}, '500000');
    assert.equal(await today(), '2500000');
    assert.equal((await agent('payment_status', { id: a1.id })).networkFee, '500000');
    await wallet('settle', { id: a1.id, outcome: 'rejected', block });
    assert.deepEqual([await today(), await spent()], ['500000', '500000']);
    const a2 = await buy('a2');
    await pay(a2.id, {}, '500000');
    await wallet('settle', { id: a2.id, outcome: 'not_included', block: null });
    assert.deepEqual([await today(), await spent()], ['500000', '500000']);
    const a3 = await buy('a3', { asset: 'EURX', amount: '125' });
    await pay(a3.id, {}, '700000');
    assert.deepEqual([await today(), await spent('EURX')], ['1200000', '125']);
    // The day changes before the chain rules it out. Today must not go below zero.
    time += day;
    await wallet('settle', { id: a3.id, outcome: 'not_included', block: null });
    assert.deepEqual([await today(), await spent(), await spent('EURX')], ['0', '500000', '0']);
    const a4 = await buy('a4');
    await wallet('decline', { id: a4.id, reason: 'insufficient_funds' });
    const refused = await agent('payment_status', { id: a4.id });
    assert.deepEqual([refused.status, refused.reason], ['declined', 'insufficient_funds']);
    // The wallet reports the fee. Then the agent sees what fits, and learns when only the fee is in the way.
    const report = (values, by = auth) => app.dispatch({ role: 'wallet', op: 'fees', auth: by, args: { values } });
    const budget = async (i = 0) => (await agent('get_budget')).assets[i];
    assert.equal((await budget()).networkFee, undefined);
    await assert.rejects(agent('fees', { values: { CCD: '1' } }));
    await assert.rejects(report({ CCD: '1' }, 'x'), /unpaired/);
    for (const bad of [{ CCD: '-1' }, { CCD: 1 }, { OTHER: '1' }, { constructor: '1' }]) await assert.rejects(report(bad));
    assert.equal((await budget()).networkFee, undefined);
    const untouched = disk;
    await report({ CCD: '2500000', EURX: '4000000' });
    assert.equal(disk, untouched, 'a fee must not write to disk');
    assert.deepEqual([(await budget()).networkFee, (await budget()).largestPaymentNow], ['2500000', '2500000']);
    assert.deepEqual([(await budget(1)).networkFee, (await budget(1)).largestPaymentNow], ['4000000', '3000000']);
    await assert.rejects(buy('f1', { amount: '2500001' }), /^Error: network_fee_over_limit$/);
    await assert.rejects(buy('f1', { amount: '3000001' }), /^Error: over_limit$/);
    await report({ CCD: '5000001', EURX: '5000001' });
    assert.deepEqual([(await budget()).largestPaymentNow, (await budget(1)).largestPaymentNow], ['0', '0']);
    await assert.rejects(buy('f1', { asset: 'EURX', amount: '1' }), /network_fee_over_limit/);
    await report({ CCD: '2500000' });
    // The same order can be asked again with an amount that fits, and the exact fee decides when it is paid.
    const f1 = await buy('f1', { amount: '2500000' });
    await assert.rejects(wallet('claim', { id: f1.id, fee: '2500001' }), /network_fee_over_limit/);
    await wallet('decline', { id: f1.id, reason: 'network_fee_over_limit' });
    assert.equal((await agent('payment_status', { id: f1.id })).reason, 'network_fee_over_limit');
    time += 900000;
    assert.equal((await budget()).networkFee, undefined, 'an old fee is not shown');
    // Without a CCD limit there is nothing to pay automatic fees from.
    const { EURX } = profile.rules.assets;
    await wallet('configure', { profile: allow({ expires: time + day, assets: { EURX } }) });
    const a5 = await buy('a5', { asset: 'EURX', amount: '125' });
    await assert.rejects(wallet('claim', { id: a5.id, fee: '1' }), /over_limit/);
    await watch();
    await wallet('lock');
    assert.equal((await watch()).paused, true);
    assert.match(await mode(), /are off now/);
    console.log('live policy ok');
    await processes();
}

/** The bundle, agent settings, SQLite, native frames and MCP in separate processes with a disposable home. */
async function processes() {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 16) || process.platform === 'win32') return;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-'));
    const { CODEX_HOME, ...rest } = process.env;
    const env = { ...rest, HOME: home, CLAUDE_CONFIG_DIR: home };
    const download = path.join(home, 'agent-companion.cjs');
    const installed = path.join(home, '.concordium-agent-wallet/agent-companion.cjs');
    const id = 'a'.repeat(32);
    const run = (...args) => spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 20000 });
    const at = (file) => path.join(home, file);
    const services = () =>
        spawnSync('pgrep', ['-f', installed + ' start'], { encoding: 'utf8' })
            .stdout.split('\n')
            .filter(Boolean);
    const children = [];
    try {
        await require('./bundle.cjs').bundle(download);
        assert.notEqual(run(download, 'setup', '--agent', 'other', '--extension', 'bad').status, 0);
        assert.notEqual(run(download, 'setup', '--agent', 'constructor', '--extension', id).status, 0);

        // Settings of other programs keep their content, and a second run changes nothing.
        const desktop = at(
            process.platform === 'darwin'
                ? 'Library/Application Support/Claude/claude_desktop_config.json'
                : '.config/Claude/claude_desktop_config.json'
        );
        fs.mkdirSync(path.dirname(desktop), { recursive: true });
        fs.writeFileSync(desktop, '{"theme":"dark","mcpServers":{"mine":{"command":"x"}}}');
        fs.mkdirSync(at('.codex'));
        fs.writeFileSync(at('.codex/config.toml'), 'model = "x"\n\n[mcp_servers.mine]\ncommand = "x"\n');
        for (const agent of ['claude-desktop', 'chatgpt', 'antigravity', 'cursor'])
            for (let i = 0; i < 2; i += 1) {
                const r = run(download, 'setup', '--agent', agent, '--extension', id);
                assert.equal(r.status, 0, r.stderr);
            }
        const command = { command: process.execPath, args: [installed, 'mcp'] };
        const servers = (file) => JSON.parse(fs.readFileSync(file)).mcpServers;
        assert.deepEqual(servers(desktop), { mine: { command: 'x' }, 'concordium-agent-wallet': command });
        assert.equal(JSON.parse(fs.readFileSync(desktop)).theme, 'dark');
        assert.deepEqual(servers(at('.gemini/config/mcp_config.json'))['concordium-agent-wallet'], command);
        assert.deepEqual(servers(at('.cursor/mcp.json'))['concordium-agent-wallet'], command);
        const toml = fs.readFileSync(at('.codex/config.toml'), 'utf8');
        assert(toml.startsWith('model = "x"\n\n[mcp_servers.mine]\ncommand = "x"\n\n[mcp_servers.concordium'));
        assert.equal(toml.split('[mcp_servers.concordium-agent-wallet]').length, 2);
        // Settings that cannot be read are left alone and the owner gets the text to add.
        fs.writeFileSync(at('.cursor/mcp.json'), '{ // comment');
        const manual = run(download, 'setup', '--agent', 'cursor', '--extension', id);
        assert(manual.status === 0 && manual.stdout.includes('"mcpServers"'));
        assert.equal(fs.readFileSync(at('.cursor/mcp.json'), 'utf8'), '{ // comment');
        fs.rmSync(download);

        const folder =
            process.platform === 'darwin' ? 'Library/Application Support/Google/Chrome' : '.config/google-chrome';
        const manifest = JSON.parse(
            fs.readFileSync(path.join(home, folder, 'NativeMessagingHosts/com.concordium.agent_wallet.json'))
        );
        assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${id}/`]);
        const frame = (message) => {
            const payload = Buffer.from(JSON.stringify(message));
            const size = Buffer.alloc(4);
            size.writeUInt32LE(payload.length);
            return Buffer.concat([size, payload]);
        };
        // An empty PATH matches a browser started from a desktop icon.
        const native = (message, origin = manifest.allowed_origins[0]) => {
            const options = { env: { HOME: home, PATH: '' }, input: frame(message), timeout: 12000 };
            const r = spawnSync(manifest.path, [origin], options);
            return r.status === 0 ? JSON.parse(r.stdout.subarray(4)) : undefined;
        };
        assert.equal(native({ op: 'hello' }).result.requested, 'Cursor');
        assert.equal(native({ op: 'hello' }, 'https://evil.example'), undefined);
        // A wallet that pays automatically keeps one process and sends it many messages, in any chunks.
        const open = spawnSync(manifest.path, manifest.allowed_origins, {
            env: { HOME: home, PATH: '' },
            input: Buffer.concat([frame({ op: 'hello' }), frame({ op: 'watch' }), frame({ op: 'hello' })]),
            timeout: 12000,
        });
        const replies = [];
        for (let rest = open.stdout; rest.length; rest = rest.subarray(4 + rest.readUInt32LE()))
            replies.push(JSON.parse(rest.subarray(4, 4 + rest.readUInt32LE())));
        assert.deepEqual([replies.length, replies[1].error, replies[2].result.requested], [3, 'unpaired', 'Cursor']);
        const { result } = native({ op: 'pair' });
        const configured = native({
            op: 'configure',
            auth: result.auth,
            args: { epoch: result.epoch, profile: { ...profile, client: result.client } },
        });
        assert(!configured.error, configured.error);
        assert(run(installed, 'wait').stdout.startsWith('Connected.'));
        // A sandbox around the agent's commands forbids the connection. The message must say what to do.
        const sandbox = path.join(home, 'sandbox.cjs');
        fs.writeFileSync(
            sandbox,
            "const s=require('node:net');s.connect=()=>{const c=new s.Socket();setImmediate(()=>c.destroy(Object.assign(new Error('connect EPERM'),{code:'EPERM'})));return c}"
        );
        const refused = spawnSync(process.execPath, ['-r', sandbox, installed, 'wait'], { env, encoding: 'utf8' });
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /^blocked_by_sandbox \(EPERM\)\n.*outside the sandbox/);
        assert.equal(JSON.parse(run(installed, 'call', 'propose_payment', '{}').stdout).error, 'invalid_input');

        // Kill the service without cleanup. Several programs that need it at once start exactly one.
        assert.equal(services().length, 1);
        process.kill(Number(services()[0]), 'SIGKILL');
        const calls = Array.from({ length: 6 }, () => {
            const child = spawn(process.execPath, [installed, 'call', 'get_budget'], { env });
            return once(child, 'exit').then(([code]) => code);
        });
        assert.deepEqual(await Promise.all(calls), [0, 0, 0, 0, 0, 0]);
        await new Promise((resolve) => setTimeout(resolve, 2500));
        assert.equal(services().length, 1);

        const mcp = spawn(process.execPath, [installed, 'mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
        children.push(mcp);
        const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
        const rpc = async (method, params, rpcId = 1) => {
            mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }) + '\n');
            return JSON.parse((await lines.next()).value).result;
        };
        await rpc('initialize', { protocolVersion: '2025-06-18' });
        mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        assert.deepEqual(
            (await rpc('tools/list')).tools.map((t) => t.name),
            ['get_budget', 'propose_payment', 'payment_status', 'cancel_proposal']
        );
        const propose = async (args) =>
            JSON.parse((await rpc('tools/call', { name: 'propose_payment', arguments: args })).content[0].text);
        assert.match((await propose({ ...order, amount: '3000001' })).hint, /Do not split/);
        assert.equal((await propose(order)).status, 'pending');
        console.log('live install and transport ok');
    } finally {
        for (const child of children) child.kill();
        for (const pid of services()) process.kill(Number(pid), 'SIGKILL');
        await new Promise((resolve) => setTimeout(resolve, 200));
        fs.rmSync(home, { recursive: true, force: true });
    }
}
main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
