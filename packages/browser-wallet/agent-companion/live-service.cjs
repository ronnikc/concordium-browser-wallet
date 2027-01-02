// Runs in the local companion, and inside the wallet for an agent that comes through a relay. It has no key, no signing
// code and no network access. The wallet window signs one order at a time after the owner approves it, or within the
// automatic limits, and reports the outcome that it read on chain.
const { Buffer } = require('node:buffer');
const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const { requireThat, fields, units } = require('./policy.cjs');
const policy = require('./live-policy.cjs');
const hash = (value) => createHash('sha256').update(value).digest();
/** Only a hash of the wallet credential is stored. */
const holds = (auth, stored) =>
    typeof auth === 'string' && Boolean(stored) && timingSafeEqual(hash(auth), Buffer.from(stored, 'hex'));
const unresolved = ['pending', 'approved', 'submitted'];
const refusals = ['over_limit', 'network_fee_over_limit', 'insufficient_funds', 'unknown_recipient'];
// The wallet looks every second while it pays automatically.
const watchTime = 6000;
// The chain changes its fees rarely and in small steps.
const feeTime = 900000;
const forAgent = (o) => ({
    id: o.id,
    order: o.order,
    status: o.status,
    simulation: false,
    network: policy.networks[o.network],
    asset: o.asset,
    amount: o.amount,
    decimals: o.decimals,
    payTo: o.payTo,
    ...(o.fee ? { networkFee: o.fee } : {}),
    ...(o.hash ? { transaction: o.hash } : {}),
    ...(o.block ? { block: o.block } : {}),
    ...(o.reason ? { reason: o.reason } : {}),
});
function service({ load, save, client, now = Date.now, perHour }) {
    const state = load() || policy.empty();
    let locked = false;
    let watched = 0;
    /** What the wallet last read from the chain, for each asset. It can refuse a request early, never allow more. */
    let fees = { at: 0, values: {} };
    function commit() {
        state.last = Math.max(now(), state.last);
        // Never continue on a partially committed reservation.
        try {
            save(state);
        } catch {
            locked = true;
            throw new Error('storage_failure');
        }
    }
    commit();
    function snapshot() {
        // The storage may return the orders in any order.
        const mine = own()
            .reverse()
            .sort((a, b) => b.created - a.created);
        const open = mine.filter((o) => unresolved.includes(o.status));
        const finished = mine.filter((o) => !unresolved.includes(o.status));
        // The wallet warns about a second payment for the same purchase, so it needs every payment of the last day.
        const recent = (o) => o.status === 'finalized' && o.created > now() - 86400000;
        return {
            client,
            epoch: state.epoch,
            grant: state.grant,
            books: state.grant
                ? Object.fromEntries(
                      Object.keys(state.grant.rules.assets).map((a) => [a, policy.book(state, a, now())])
                  )
                : {},
            orders: [...open, ...finished.filter((o, i) => i < 32 || recent(o))],
        };
    }
    const own = () => Object.values(state.orders).filter((o) => policy.isOwn(state, o));
    const feeOf = (asset, time) =>
        time - fees.at < feeTime && typeof asset === 'string' && Object.hasOwn(fees.values, asset)
            ? units(fees.values[asset])
            : undefined;
    function approval(time) {
        if (!state.grant.rules.automatic) return 'The owner approves every payment in the wallet.';
        if (!state.grant.paused && time - watched < watchTime)
            return 'Automatic. The wallet pays requests within these limits without asking the owner.';
        return 'Automatic payments are off now. Requests wait until the owner opens the wallet and approves them or turns automatic payments on.';
    }
    function budget() {
        const { grant } = state;
        return {
            network: policy.networks[grant.network],
            payer: grant.payer,
            ...(grant.agentId ? { agentId: grant.agentId } : {}),
            paused: Boolean(grant.paused),
            approval: approval(now()),
            fees:
                'Network fees are paid in CCD and count towards the daily and total CCD limits. ' +
                'networkFee is the fee for one payment now. largestPaymentNow already leaves room for it.',
            recipients: grant.rules.recipients,
            expires: grant.rules.expires || null,
            assets: Object.entries(grant.rules.assets).map(([asset, caps]) => {
                const b = policy.book(state, asset, now());
                const fee = feeOf(asset, now());
                const left = (limit, used) => String(units(limit) > units(used) ? units(limit) - units(used) : 0n);
                return {
                    asset,
                    decimals: caps.decimals,
                    perPayment: caps.per,
                    leftToday: left(caps.daily, b.today),
                    leftTotal: left(caps.total, b.spent),
                    paymentsLeftToday: Math.max(0, caps.count - b.count),
                    ...(fee === undefined
                        ? {}
                        : { networkFee: String(fee), largestPaymentNow: policy.largest(state, asset, now(), fee) }),
                };
            }),
        };
    }
    function find(args) {
        const o = typeof args.id === 'string' && Object.hasOwn(state.orders, args.id) && state.orders[args.id];
        requireThat(o && policy.isOwn(state, o), 'not_found');
        return o;
    }
    /** The owner sees this request in the wallet. The name is a claim made by the agent. */
    function request(app) {
        state.app = app;
        if (!state.grant) state.requested = app;
        commit();
    }
    function agent(op, args, time) {
        if (op === 'connect') {
            fields(args, ['app']);
            requireThat(typeof args.app === 'string' && /^[A-Za-z0-9 .-]{1,40}$/.test(args.app), 'invalid_name');
            request(args.app);
            return { connected: Boolean(state.authority && state.grant) };
        }
        if (!state.authority || !state.grant) {
            if (op === 'get_budget') request(state.app || 'Local agent');
            throw new Error('not_paired');
        }
        if (op === 'get_budget') {
            fields(args, []);
            return budget();
        }
        if (op === 'propose_payment') {
            const o = policy.propose(state, args, time, perHour, feeOf(args.asset, time));
            commit();
            return forAgent(o);
        }
        fields(args, ['id']);
        const o = find(args);
        if (op === 'cancel_proposal') {
            requireThat(o.status === 'pending' || o.status === 'cancelled', 'already_handled');
            o.status = 'cancelled';
            commit();
        } else requireThat(op === 'payment_status', 'unknown_method');
        return forAgent(o);
    }
    function disconnect() {
        fees = { at: 0, values: {} };
        policy.stop(state);
        Object.assign(state, { grant: null, authority: null, requested: null });
    }
    function wallet(op, args, time) {
        if (op === 'status') return;
        if (op === 'lock') {
            policy.stop(state);
            return;
        }
        // Reporting on an order that may be on chain must work after a pause or a policy edit.
        if (op === 'settle') {
            fields(args, ['id', 'outcome', 'block']);
            const o = find(args);
            requireThat(o.status === 'submitted', 'already_handled');
            if (args.outcome === 'finalized') {
                requireThat(/^[a-f0-9]{64}$/.test(args.block), 'invalid_block');
                o.status = 'finalized';
                o.block = args.block;
            } else {
                requireThat(['rejected', 'not_included'].includes(args.outcome), 'invalid_outcome');
                policy.refund(state, o, time, args.outcome);
            }
            return;
        }
        if (op === 'release') {
            fields(args, ['id']);
            const o = find(args);
            // No hash was recorded, and the wallet records one before it broadcasts.
            requireThat(o.status === 'approved', 'already_handled');
            policy.refund(state, o, time, 'not_signed');
            return;
        }
        requireThat(args.epoch === state.epoch, 'stale_review');
        const { epoch, ...input } = args;
        switch (op) {
            case 'configure':
                fields(input, ['profile']);
                requireThat(input.profile?.client === client, 'wrong_client');
                policy.configure(state, input.profile, time);
                break;
            case 'claim':
                fields(input, ['id', 'fee']);
                policy.claim(state, find(input), input.fee, time);
                break;
            case 'signed': {
                fields(input, ['id', 'hash', 'expiry']);
                const o = find(input);
                requireThat(o.status === 'approved' && !state.grant.paused, 'already_handled');
                requireThat(
                    /^[a-f0-9]{64}$/.test(input.hash) && Number.isSafeInteger(input.expiry) && input.expiry > time,
                    'invalid_transaction'
                );
                Object.assign(o, { hash: input.hash, expiry: input.expiry, status: 'submitted' });
                break;
            }
            case 'decline': {
                // The wallet adds a reason when it refuses a payment on its own.
                const { reason, ...rest } = input;
                fields(rest, ['id']);
                requireThat(reason === undefined || refusals.includes(reason), 'invalid_reason');
                const o = find(rest);
                requireThat(o.status === 'pending', 'already_handled');
                o.status = 'declined';
                if (reason) o.reason = reason;
                break;
            }
            case 'revoke':
                fields(input, []);
                disconnect();
                break;
            default:
                throw new Error('unknown_method');
        }
    }
    async function handle({ role, op, args = {}, auth }) {
        requireThat(!locked, 'storage_failure');
        const time = now();
        requireThat(time >= state.last, 'clock_rollback');
        for (const o of Object.values(state.orders))
            if (o.status === 'pending' && o.expires <= time) o.status = 'expired';
        if (role === 'agent') return agent(op, args, time);
        requireThat(role === 'wallet', 'unpaired');
        if (op === 'hello') return { client, requested: state.requested || null, connected: Boolean(state.authority) };
        if (op === 'pair') {
            // The latest wallet wins and the earlier permissions end. The wallet compares the permissions
            // with its own copy, so a program that pairs here cannot widen what the owner agreed to.
            fields(args, []);
            const { requested } = state;
            disconnect();
            const key = randomBytes(32).toString('hex');
            Object.assign(state, { requested, authority: hash(key).toString('hex') });
            commit();
            return { auth: key, ...snapshot() };
        }
        requireThat(holds(auth, state.authority), 'unpaired');
        if (op === 'watch') {
            // Asked every second by a wallet that pays automatically. It writes nothing to disk.
            fields(args, []);
            watched = time;
            return {
                epoch: state.epoch,
                paused: !state.grant || Boolean(state.grant.paused),
                open: Boolean(state.grant) && own().some((o) => unresolved.includes(o.status)),
            };
        }
        if (op === 'fees') {
            fields(args, ['values']);
            const names = Object.keys(args.values ?? {});
            requireThat(state.grant && names.every((a) => Object.hasOwn(state.grant.rules.assets, a)), 'invalid_input');
            names.forEach((a) => units(args.values[a]));
            fees = { at: time, values: { ...args.values } };
            return {};
        }
        // Work on a copy. A refused request must not leave a half-applied policy or reservation behind.
        const before = structuredClone(state);
        try {
            wallet(op, args, time);
        } catch (e) {
            Object.assign(state, before);
            throw e;
        }
        commit();
        if (op === 'revoke') return { revoked: true };
        return snapshot();
    }
    let queue = Promise.resolve();
    function dispatch(request) {
        const next = queue.then(() => handle(request));
        queue = next.catch(() => {});
        return next;
    }
    return { dispatch };
}
module.exports = { service };
