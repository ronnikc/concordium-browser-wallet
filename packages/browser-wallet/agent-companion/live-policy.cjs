// Limits for real payments. The wallet signs, this journal decides whether it may be asked to.
// Amounts are atomic decimal strings. Only the wallet may supply token precision or limits.
const { Buffer } = require('node:buffer');
const { randomUUID, createHash } = require('node:crypto');
const { requireThat, fields, units, day, merchantOrigin } = require('./policy.cjs');
const networks = Object.freeze({
    '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478': 'mainnet',
    '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796': 'testnet',
});
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const reviewTime = 600000;
const dayTime = 86400000;
const longestAutomatic = 31 * dayTime;
const fullJournal = 5000;
/** Decode a Concordium address, base58check with version byte 1. Returns the 32 account bytes as hex. */
function address(value) {
    requireThat(typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{50}$/.test(value), 'invalid_address');
    let n = 0n;
    for (const c of value) n = n * 58n + BigInt(alphabet.indexOf(c));
    const hex = n.toString(16).padStart(74, '0');
    requireThat(hex.length === 74 && hex.startsWith('01'), 'invalid_address');
    const bytes = Buffer.from(hex, 'hex');
    const twice = createHash('sha256')
        .update(createHash('sha256').update(bytes.subarray(0, 33)).digest())
        .digest();
    requireThat(twice.subarray(0, 4).equals(bytes.subarray(33)), 'invalid_address');
    return hex.slice(2, 66);
}
/** The last three bytes of an address select an alias of the same account. */
const sameAccount = (a, b) => address(a).slice(0, 58) === address(b).slice(0, 58);

function checkRules(input, now) {
    requireThat(input && typeof input === 'object', 'invalid_policy');
    const { automatic = false, ...rules } = input;
    fields(rules, ['assets', 'recipients', 'expires']);
    requireThat(typeof automatic === 'boolean', 'invalid_policy');
    // Nobody looks at an automatic payment first, so it needs an end date.
    requireThat(!automatic || (rules.expires > now && rules.expires <= now + longestAutomatic), 'invalid_automatic');
    requireThat(Number.isSafeInteger(rules.expires) && (rules.expires === 0 || rules.expires > now), 'invalid_policy');
    requireThat(
        rules.recipients === null ||
            (Array.isArray(rules.recipients) && rules.recipients.length > 0 && rules.recipients.length <= 32),
        'invalid_recipients'
    );
    rules.recipients?.forEach(address);
    requireThat(rules.assets && typeof rules.assets === 'object' && !Array.isArray(rules.assets), 'invalid_policy');
    const names = Object.keys(rules.assets);
    requireThat(names.length > 0 && names.length <= 16, 'invalid_policy');
    for (const name of names) {
        requireThat(/^[A-Za-z0-9.%-]{1,128}$/.test(name), 'unsupported_asset');
        const caps = rules.assets[name];
        fields(caps, ['decimals', 'per', 'daily', 'total', 'count']);
        requireThat(
            Number.isInteger(caps.decimals) &&
                caps.decimals >= 0 &&
                caps.decimals <= 255 &&
                (name !== 'CCD' || caps.decimals === 6),
            'invalid_decimals'
        );
        requireThat(
            units(caps.per) <= units(caps.daily) &&
                units(caps.daily) <= units(caps.total) &&
                Number.isSafeInteger(caps.count) &&
                caps.count >= 0 &&
                caps.count <= 1000,
            'invalid_caps'
        );
    }
    return structuredClone(input);
}
const empty = () => ({ version: 1, epoch: 0, last: 0, grant: null, orders: {}, accounts: {} });
/** Stop new work. An order that may already be on chain keeps its state until it is reconciled. */
function stop(state) {
    state.epoch += 1;
    for (const o of Object.values(state.orders)) if (o.status === 'pending') o.status = 'cancelled';
    if (state.grant) state.grant.paused = true;
}
const ledgerKey = ({ network, payer }) => network + ':' + address(payer);
const isOwn = (state, o) => Boolean(state.grant) && o.ledger === ledgerKey(state.grant);
function book(state, asset, now) {
    const books = (state.accounts[ledgerKey(state.grant)] ??= {});
    if (!Object.hasOwn(books, asset)) books[asset] = { spent: '0', today: '0', count: 0, date: day(now) };
    const b = books[asset];
    if (b.date !== day(now)) Object.assign(b, { today: '0', count: 0, date: day(now) });
    return b;
}
function configure(state, input, now) {
    const { agentId, ...required } = input;
    fields(required, ['name', 'payer', 'network', 'client', 'rules']);
    if (agentId !== undefined) {
        // Public registry data that the wallet read from the chain. The agent may show it to a merchant.
        fields(agentId, ['token', 'contract', 'owner']);
        requireThat(/^\d{1,20}$/.test(agentId.token) && /^<\d{1,10},0>$/.test(agentId.contract), 'invalid_agent_id');
        address(agentId.owner);
    }
    requireThat(typeof input.name === 'string' && input.name.trim() && input.name.length <= 40, 'invalid_name');
    requireThat(typeof input.network === 'string' && Object.hasOwn(networks, input.network), 'unsupported_network');
    address(input.payer);
    const rules = checkRules(input.rules, now);
    requireThat(!rules.recipients?.some((r) => sameAccount(r, input.payer)), 'invalid_recipients');
    requireThat(!state.grant || ledgerKey(state.grant) === ledgerKey(input), 'revoke_first');
    // Token precision is part of the recorded spend. Never reinterpret an existing total.
    for (const [name, caps] of Object.entries(state.grant?.rules.assets || {}))
        requireThat(
            !Object.hasOwn(rules.assets, name) || rules.assets[name].decimals === caps.decimals,
            'invalid_decimals'
        );
    stop(state);
    state.grant = { ...input, rules, paused: false };
}
/**
 * Every check that must hold when an order is proposed and again when the wallet is about to sign it.
 * The network fee is known only to the wallet. It counts towards the daily and total CCD limits.
 */
function assess(state, o, now, fee = 0n) {
    const { grant } = state;
    requireThat(grant && !grant.paused && o.epoch === state.epoch && isOwn(state, o), 'inactive');
    requireThat(now < o.expires && (!grant.rules.expires || now < grant.rules.expires), 'expired');
    requireThat(Object.hasOwn(grant.rules.assets, o.asset), 'unsupported_asset');
    requireThat(
        grant.rules.recipients === null || grant.rules.recipients.some((r) => sameAccount(r, o.payTo)),
        'recipient_blocked'
    );
    const caps = grant.rules.assets[o.asset];
    const b = book(state, o.asset, now);
    const value = units(o.amount);
    requireThat(
        value <= units(caps.per) &&
            value + units(b.today) <= units(caps.daily) &&
            value + units(b.spent) <= units(caps.total) &&
            b.count < caps.count,
        'over_limit'
    );
    const ccd = Object.hasOwn(grant.rules.assets, 'CCD') && grant.rules.assets.CCD;
    requireThat(ccd || !fee || !grant.rules.automatic, 'network_fee_over_limit');
    if (!ccd || !fee) return;
    const total = fee + (o.asset === 'CCD' ? value : 0n);
    const used = book(state, 'CCD', now);
    requireThat(
        total + units(used.today) <= units(ccd.daily) && total + units(used.spent) <= units(ccd.total),
        'network_fee_over_limit'
    );
}
/** Forget old requests that were never approved, so an agent cannot fill the journal. What was paid stays. */
function tidy(state, now) {
    const over = ['cancelled', 'declined', 'expired'];
    if (Object.keys(state.orders).length < fullJournal / 5) return;
    for (const o of Object.values(state.orders))
        if (over.includes(o.status) && !o.fee && o.created <= now - dayTime) delete state.orders[o.id];
}
/** The largest payment that fits now, with its network fee. */
function largest(state, asset, now, fee) {
    const { assets } = state.grant.rules;
    const caps = assets[asset];
    const b = book(state, asset, now);
    if (b.count >= caps.count) return '0';
    const ccd = Object.hasOwn(assets, 'CCD') && assets.CCD;
    const used = ccd && book(state, 'CCD', now);
    const room = ccd ? [units(ccd.daily) - units(used.today) - fee, units(ccd.total) - units(used.spent) - fee] : [];
    if (room.some((n) => n < 0n) || (!ccd && fee && state.grant.rules.automatic)) return '0';
    const most = [units(caps.per), units(caps.daily) - units(b.today), units(caps.total) - units(b.spent)];
    if (asset === 'CCD') most.push(...room);
    const least = most.reduce((a, n) => (n < a ? n : a));
    return String(least > 0n ? least : 0n);
}
/** `fee` is what the wallet last reported for this asset. The exact fee counts when the payment is claimed. */
function propose(state, args, now, perHour = Infinity, fee = 0n) {
    fields(args, ['order', 'origin', 'payTo', 'asset', 'amount']);
    requireThat(typeof args.order === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(args.order), 'invalid_order');
    merchantOrigin(args.origin);
    requireThat(typeof args.asset === 'string', 'unsupported_asset');
    requireThat(units(args.amount) > 0n, 'invalid_units');
    const { grant } = state;
    requireThat(grant && !grant.paused, 'inactive');
    requireThat(!sameAccount(args.payTo, grant.payer), 'invalid_address');
    const existing = Object.values(state.orders).find((x) => x.order === args.order && isOwn(state, x));
    if (existing) {
        requireThat(
            ['origin', 'payTo', 'asset', 'amount'].every((k) => existing[k] === args[k]),
            'order_conflict'
        );
        return existing;
    }
    tidy(state, now);
    const all = Object.values(state.orders);
    requireThat(all.length < fullJournal, 'journal_full');
    requireThat(all.filter((x) => x.created > now - dayTime / 24).length < perHour, 'too_many_requests');
    const o = {
        ...args,
        id: randomUUID(),
        epoch: state.epoch,
        ledger: ledgerKey(grant),
        network: grant.network,
        payer: grant.payer,
        created: now,
        expires: now + reviewTime,
        status: 'pending',
    };
    assess(state, o, now, fee);
    requireThat(
        !Object.values(state.orders).some((x) => isOwn(state, x) && ['pending', 'approved'].includes(x.status)),
        'review_pending'
    );
    o.decimals = grant.rules.assets[o.asset].decimals;
    state.orders[o.id] = o;
    return o;
}
/** Add to a book, or take back from it. An amount from an earlier day leaves today alone. */
function move(state, asset, value, date, now) {
    const b = book(state, asset, now);
    b.spent = String(units(b.spent) + value);
    if (b.date === date) b.today = String(units(b.today) + value);
    return b;
}
/** Reserve the full amount and the network fee before the wallet is allowed to sign. */
function claim(state, o, fee, now) {
    requireThat(o.status === 'pending', 'already_handled');
    assess(state, o, now, units(fee));
    const b = move(state, o.asset, units(o.amount), day(now), now);
    move(state, 'CCD', units(fee), day(now), now);
    b.count += 1;
    o.fee = fee;
    o.day = b.date;
    o.status = 'approved';
}
/** Give a reservation back. Only valid when the chain proves that no amount moved. A rejected transaction still costs its fee. */
function refund(state, o, now, reason) {
    move(state, o.asset, -units(o.amount), o.day, now);
    if (reason !== 'rejected') move(state, 'CCD', -units(o.fee ?? '0'), o.day, now);
    o.status = 'failed';
    o.reason = reason;
}
module.exports = { networks, address, sameAccount, empty, stop, isOwn, book, configure, largest, propose, claim, refund };
