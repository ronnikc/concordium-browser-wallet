// Lets an agent outside this computer ask for payments, through a relay that the owner chose.
// The relay only passes messages on. The request list, the limits and the history are kept here, and no message
// from the relay can approve, sign or change anything: it can only use the four functions that every agent has.
// A relay that was taken over could ask for payments of its own. So the owner sees the recipient and the amount of each
// payment first, or allows automatic payments within limits, to named accounts or to any account.
import { ConcordiumGRPCWebClient } from '@concordium/web-sdk';
import * as ed from '@noble/ed25519';
import { ExtensionMessageHandler } from '@messaging';
import { GRPCTIMEOUT } from '@shared/constants/networkConfiguration';
import { storedCurrentNetwork } from '@shared/storage/access';
import { logError } from '@shared/utils/log-helpers';
import {
    callCompanion,
    isRemote,
    LiveOrder,
    reportFees,
    settle,
    Transport,
} from '@popup/popupX/pages/AgentWallet/live';
import {
    parseCode,
    parseRelay,
    RelayApp,
    RelayRequest,
    RelayStatus,
    relayVersion,
} from '@popup/popupX/pages/AgentWallet/relay';
import { service } from '../../agent-companion/live-service.cjs';
import { forgetPasscode, paysAutomatically, setRelayTransport, stop } from './agent-wallet';

const saved = 'agentWalletRelayV1';
const journal = 'agentWalletRelayJournalV1';
const alarm = 'agentWalletRelay';
/** Chrome stops a worker after 30 seconds without messages. */
const PING_INTERVAL = 20000;
const SILENCE_LIMIT = 50000;
const REPLY_TIMEOUT = 15000;
const SETTLE_TIMEOUT = 8000;
const FEE_TIMEOUT = 4000;
const FEES_LAST = 60000;
const LONGEST_WAIT = 60000;
const MAX_MESSAGE = 16384;
const REQUESTS_PER_HOUR = 30;
const agentOps = ['get_budget', 'propose_payment', 'payment_status', 'cancel_proposal'];

type Remote = RelayApp & { secret: string; ended?: boolean };
type Request = { role: 'agent' | 'wallet'; op: string; args: Record<string, unknown>; auth?: string };
type Journal = { orders: Record<string, LiveOrder> };
const codeOf = (e: unknown) => (e instanceof Error && /^[a-z_]{1,48}$/.test(e.message) ? e.message : 'wallet_error');

// --- The policy of the companion, with the storage of the extension in place of its file ---

let open: LiveOrder[] = [];
let badge = '';
function showBadge() {
    const waiting = open.filter((o) => o.expires > Date.now()).length;
    const count = waiting ? String(waiting) : '';
    const next = paysAutomatically() ? 'AUTO' : count;
    if (next !== badge) chrome.action.setBadgeText({ text: next });
    badge = next;
}

let engine: Promise<(request: Request) => Promise<unknown>> | undefined;
async function openEngine() {
    const state = (await chrome.storage.local.get(journal))[journal] as Journal | undefined;
    let unsaved: Journal | undefined;
    const { dispatch } = service({
        client: 'relay',
        perHour: REQUESTS_PER_HOUR,
        load: () => state,
        save: (next: Journal) => {
            unsaved = next;
        },
    });
    const store = async () => {
        if (!unsaved) return;
        const next = unsaved;
        unsaved = undefined;
        await chrome.storage.local.set({ [journal]: next });
        open = Object.values(next.orders).filter((o) => o.status === 'pending');
        showBadge();
    };
    return (request: Request) => dispatch(request).finally(store);
}
let queue: Promise<unknown> = Promise.resolve();
/** One request at a time. Nobody gets an answer before it is stored. */
function ask(request: Request): Promise<unknown> {
    const next = queue.then(async () => {
        engine ??= openEngine();
        try {
            return await (
                await engine
            )(request);
        } catch (e) {
            // After a storage error the memory is ahead of the disk. Read it again.
            if (codeOf(e) === 'wallet_error') engine = undefined;
            throw e;
        }
    });
    queue = next.catch(() => undefined);
    return next;
}

const fromOwner = ({ op, args, auth }: Parameters<Transport>[0]) => ask({ role: 'wallet', op, args, auth });
const direct: Transport = (message) =>
    fromOwner(message).then(
        (result) => ({ result }),
        (e) => ({ error: codeOf(e) })
    );
setRelayTransport(direct);

/** The owner may have closed the wallet before the payment was final. Look it up when the agent asks. */
async function reconcile(id: unknown) {
    const order = (await callCompanion('status', {}, direct)).orders.find((o) => o.id === id);
    const network = await storedCurrentNetwork.get();
    if (order?.status !== 'submitted' || network?.genesisHash !== order.network) return;
    const client = new ConcordiumGRPCWebClient(network.grpcUrl, network.grpcPort, { timeout: GRPCTIMEOUT });
    await settle(client, order, direct);
}
/** The network fee of today belongs to the budget. Without it, the agent learns about the fee only when it is refused. */
let feesOf = '';
let feesAt = 0;
async function refreshFees() {
    const { grant, epoch } = await callCompanion('status', {}, direct);
    const network = await storedCurrentNetwork.get();
    if (!grant || network?.genesisHash !== grant.network) return;
    const permission = `${grant.network}:${epoch}`;
    if (feesOf === permission && Date.now() - feesAt < FEES_LAST) return;
    const client = new ConcordiumGRPCWebClient(network.grpcUrl, network.grpcPort, { timeout: GRPCTIMEOUT });
    await reportFees(client, grant, direct);
    feesOf = permission;
    feesAt = Date.now();
}
const within = (task: Promise<unknown>, time: number) =>
    Promise.race([
        task,
        new Promise((resolve) => {
            setTimeout(resolve, time);
        }),
    ]);

async function fromAgent(op: unknown, args: unknown) {
    if (typeof op !== 'string' || !agentOps.includes(op)) throw new Error('unknown_method');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('invalid_input');
    const input = args as Record<string, unknown>;
    if (op === 'payment_status')
        await within(
            reconcile(input.id).catch(() => undefined),
            SETTLE_TIMEOUT
        );
    if (op === 'get_budget' || op === 'propose_payment')
        await within(
            refreshFees().catch(() => undefined),
            FEE_TIMEOUT
        );
    return ask({ role: 'agent', op, args: input });
}

// --- The connection to the relay ---

type Link = {
    online: boolean;
    request: (type: string, content?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    close: () => void;
};
const failures: Record<string, string> = {
    unknown_code: 'The relay does not know this code. Check it, or start again in your agent app for a new one.',
    too_many_requests: 'Too many tries. Wait a few minutes and start again in your agent app.',
};
const unreachable = 'The relay could not be reached.';

/** Prove to the relay that this is the same wallet as before. The key exists only for this one connection. */
async function prove(origin: string, nonce: unknown, secret: string, known: boolean) {
    if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) throw new Error('invalid_challenge');
    // The address is part of it, so one relay cannot use the answer at another.
    const text = new TextEncoder().encode(`concordium-agent-wallet-relay:1:${origin}:${nonce}`);
    return {
        type: 'hello',
        known,
        key: ed.utils.bytesToHex(await ed.getPublicKey(secret)),
        signature: ed.utils.bytesToHex(await ed.sign(text, secret)),
    };
}

/** Resolves when the relay accepted the key. `closed` tells whether the relay said that it does not know it. */
function connect(
    { url, secret }: Pick<Remote, 'url' | 'secret'>,
    isOpen: () => boolean,
    closed: (ended: boolean) => void
): Promise<Link> {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/wallet`);
        const waiting = new Map<number, (reply: Record<string, unknown> | undefined) => void>();
        let count = 0;
        let heard = Date.now();
        let ended = false;
        let finished = false;
        const say = (message: object) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
        };
        const timer = setInterval(() => {
            if (Date.now() - heard > SILENCE_LIMIT) socket.close();
            say({ type: 'ping' });
            showBadge();
            forgetPasscode().catch(logError);
        }, PING_INTERVAL);
        const link: Link = {
            online: false,
            request: (type, content = {}) =>
                new Promise((done, fail) => {
                    count += 1;
                    const id = count;
                    const limit = setTimeout(() => waiting.get(id)?.(undefined), REPLY_TIMEOUT);
                    waiting.set(id, (reply) => {
                        clearTimeout(limit);
                        waiting.delete(id);
                        const error = reply?.error as string;
                        if (reply && !error) done(reply);
                        else fail(new Error(reply ? failures[error] ?? 'The relay refused this.' : unreachable));
                    });
                    say({ ...content, type, id });
                }),
            close: () => socket.close(),
        };
        const finish = () => {
            if (finished) return;
            finished = true;
            clearInterval(timer);
            link.online = false;
            Array.from(waiting.values()).forEach((done) => done(undefined));
            reject(new Error(unreachable));
            closed(ended);
        };
        socket.onclose = finish;
        socket.onerror = finish;
        socket.onmessage = async ({ data }) => {
            if (typeof data !== 'string' || data.length > MAX_MESSAGE) return;
            heard = Date.now();
            try {
                const message = JSON.parse(data);
                switch (message.type) {
                    case 'challenge':
                        say(await prove(url, message.nonce, secret, isOpen()));
                        break;
                    case 'ready':
                        link.online = true;
                        resolve(link);
                        break;
                    case 'reply':
                        waiting.get(message.id)?.(message);
                        break;
                    case 'gone':
                        ended = true;
                        socket.close();
                        break;
                    case 'call':
                        say({
                            type: 'answer',
                            id: message.id,
                            ...(await (isOpen()
                                ? fromAgent(message.op, message.args)
                                : Promise.reject(new Error('not_paired'))
                            ).then(
                                (result) => ({ result }),
                                (e) => ({ error: codeOf(e) })
                            )),
                        });
                        break;
                    default:
                }
            } catch {
                // A relay that sends nonsense gets no answer.
            }
        };
    });
}

const readRemote = async (): Promise<Remote | undefined> => (await chrome.storage.local.get(saved))[saved];
const writeRemote = (remote: Remote) => chrome.storage.local.set({ [saved]: remote });

/** `asking` until the owner selects Connect. Then the same connection goes on as `current`. */
let asking: (Remote & { link: Link }) | undefined;
let current: { secret: string; link?: Link } | undefined;
let wait = 1000;

async function resume() {
    if (current) return;
    const remote = await readRemote();
    if (!remote || remote.ended || current) return;
    const mine: { secret: string; link?: Link } = { secret: remote.secret };
    current = mine;
    await chrome.alarms.create(alarm, { periodInMinutes: 1 });
    try {
        mine.link = await connect(
            remote,
            () => current === mine,
            // eslint-disable-next-line @typescript-eslint/no-use-before-define
            (ended) => lost(remote.secret, ended)
        );
        wait = 1000;
        // The owner may have moved the end date while the relay was away.
        const { grant } = await callCompanion('status', {}, direct);
        if (grant) await mine.link.request('renew', { expires: grant.rules.expires });
    } catch {
        // `lost` tries again.
    }
}
async function lost(secret: string, ended: boolean) {
    if (asking?.secret === secret) asking = undefined;
    if (current?.secret !== secret) return;
    current = undefined;
    const remote = await readRemote();
    if (remote?.secret !== secret) return;
    if (ended) {
        // Nobody can ask any more, so do not keep the key of the agent account.
        if (await isRemote()) stop('The relay has ended this connection.');
        await writeRemote({ ...remote, ended });
        await chrome.alarms.clear(alarm);
        return;
    }
    setTimeout(() => resume().catch(logError), wait * (1 + Math.random()));
    wait = Math.min(wait * 2, LONGEST_WAIT);
}

async function forgetRemote() {
    const link = current?.link;
    current = undefined;
    await chrome.storage.local.remove(saved);
    await chrome.alarms.clear(alarm);
    // The wallet already refuses the agent, whatever the relay does with this.
    await link?.request('disconnect').catch(() => undefined);
    link?.close();
}

async function cancel() {
    const link = asking?.link;
    asking = undefined;
    await link?.request('deny').catch(() => undefined);
    link?.close();
}

async function pair(address: string, text: string) {
    const url = parseRelay(address);
    const code = parseCode(text);
    await cancel();
    const secret = ed.utils.bytesToHex(ed.utils.randomPrivateKey());
    const link = await connect(
        { url, secret },
        () => current?.secret === secret,
        (ended) => lost(secret, ended)
    );
    try {
        const { host } = await link.request('pair', { code });
        if (typeof host !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(host)) throw new Error('The relay refused this.');
        asking = { url, secret, host, link };
    } catch (e) {
        link.close();
        throw e;
    }
}

/** The owner approved the permissions. Only now does the agent app get access. */
async function accept(expires: number) {
    if (!asking) throw new Error('The code has expired. Start again in your agent app.');
    const { link, ...remote } = asking;
    asking = undefined;
    await writeRemote(remote);
    current = { secret: remote.secret, link };
    await chrome.alarms.create(alarm, { periodInMinutes: 1 });
    try {
        await link.request('approve', { expires });
    } catch (e) {
        await forgetRemote();
        throw e;
    }
}

async function call(message: Parameters<Transport>[0]) {
    const result = await fromOwner(message);
    if (message.op === 'revoke') await forgetRemote();
    // The relay ends the access of the app on the same day as the wallet.
    if (message.op === 'configure')
        current?.link
            ?.request('renew', { expires: (message.args.profile as { rules: { expires: number } }).rules.expires })
            .catch(logError);
    return result;
}

async function status(): Promise<RelayStatus> {
    const remote = await readRemote();
    const app = ({ url, host }: RelayApp) => ({ url, host });
    return {
        version: relayVersion,
        ...(asking ? { asking: app(asking) } : {}),
        ...(remote
            ? {
                  connected: {
                      ...app(remote),
                      online: Boolean(current?.link?.online),
                      ended: Boolean(remote.ended),
                  },
              }
            : {}),
    };
}

chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === alarm) resume().catch(logError);
});
resume().catch(logError);

const agentRelayHandler: ExtensionMessageHandler = (msg, _sender, respond) => {
    const request = msg.payload as RelayRequest;
    if (request.action === 'call') {
        call(request.message).then(
            (result) => respond({ result }),
            (e) => respond({ error: codeOf(e) })
        );
        return true;
    }
    (async () => {
        if (request.action === 'pair') await pair(request.url, request.code);
        if (request.action === 'connect') await accept(request.expires);
        if (request.action === 'cancel') await cancel();
        return status();
    })().then(
        (result) => respond({ result }),
        (e: Error) => respond({ error: e.message || 'Unable to complete this step.' })
    );
    return true;
};
export default agentRelayHandler;
