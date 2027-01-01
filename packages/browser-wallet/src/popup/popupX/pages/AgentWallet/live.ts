import {
    AccountAddress,
    AccountInfo,
    AccountTransactionInput,
    AccountTransactionType,
    CcdAmount,
    ConcordiumGRPCClient,
    convertEnergyToMicroCcd,
    getEnergyCost,
    isRejectTransaction,
    TransactionHash,
    TransactionStatusEnum,
} from '@concordium/web-sdk';
import { Cbor, CborAccountAddress, TokenAmount, TokenId, TokenOperationType } from '@concordium/web-sdk/plt';
import { relayRequest } from './relay';

export type LiveCaps = { decimals: number; per: string; daily: string; total: string; count: number };
export type LiveRules = {
    assets: Record<string, LiveCaps>;
    recipients: string[] | null;
    expires: number;
    /** The wallet may pay within the limits without a click. Older grants do not have it. */
    automatic?: boolean;
};
/** The registry record that names the owner of the agent and the account it pays from. All of it is public. */
export type LiveAgentId = { token: string; contract: string; owner: string };
export type LiveGrant = {
    name: string;
    payer: string;
    network: string;
    client: string;
    rules: LiveRules;
    agentId?: LiveAgentId;
    paused?: boolean;
};
export type LiveOrder = {
    id: string;
    order: string;
    origin: string;
    payTo: string;
    payer: string;
    network: string;
    asset: string;
    decimals: number;
    amount: string;
    fee?: string;
    status: 'pending' | 'approved' | 'submitted' | 'finalized' | 'failed' | 'declined' | 'cancelled' | 'expired';
    created: number;
    expires: number;
    hash?: string;
    expiry?: number;
    block?: string;
    reason?: string;
};
export type LiveState = {
    client: string;
    epoch: number;
    grant: LiveGrant | null;
    books: Record<string, { spent: string; today: string; count: number; date: string }>;
    orders: LiveOrder[];
};

/** What the companion tells a wallet that is not connected yet. The agent chose the name itself. */
export type LiveRequest = { requested: string | null; connected: boolean };

const host = 'com.concordium.agent_wallet';
const connection = 'agentWalletConnectionV1';
/** `relay` is set for an agent outside this computer. The background of the wallet then takes the place of the companion. */
type Connection = { auth: string; grant?: LiveGrant; relay?: true };
const readConnection = async (): Promise<Connection | undefined> =>
    (await chrome.storage.local.get(connection))[connection];

/** Chrome storage returns the keys of an object in another order, so compare them sorted. */
const terms = ({ paused, ...grant }: LiveGrant) =>
    JSON.stringify(grant, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
            : value
    );
/** The companion runs outside the browser. Never act on permissions that differ from what the owner approved here. */
export const isApproved = (reported: LiveGrant, approved?: LiveGrant) =>
    Boolean(approved) && terms(reported) === terms(approved as LiveGrant);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { result?: any; error?: string };
export type Transport = (message: { op: string; args: Record<string, unknown>; auth?: string }) => Promise<Reply>;
/** Starts the companion for one message. */
const once: Transport = (message) => chrome.runtime.sendNativeMessage(host, message);
export const viaRelay: Transport = (message) => relayRequest({ action: 'call', message });
/** Whether the connected agent comes through a relay. */
export const isRemote = async () => Boolean((await readConnection())?.relay);
export const openPort = () => chrome.runtime.connectNative(host);

/**
 * - `companion`: the companion refused, or did not answer when there is no code.
 * - `unapproved`: the owner has to approve again before anything can be paid.
 * - `refused`: this payment can never succeed as it is, so asking again does not help. The code tells the agent why.
 */
export class AgentError extends Error {
    constructor(public kind: 'companion' | 'unapproved' | 'refused', message: string, public code?: string) {
        super(message);
    }
}
const refusal = (
    message: string,
    code: 'over_limit' | 'network_fee_over_limit' | 'insufficient_funds' | 'unknown_recipient'
) => new AgentError('refused', message, code);
async function native(op: string, args: Record<string, unknown>, auth?: string, transport = once) {
    const reply = await transport({ op, args, auth }).catch(() => undefined);
    if (!reply?.result) {
        const code = reply?.error;
        // The wallet checks its own input before it asks, so a companion that refuses it is an old one.
        if (['invalid_input', 'invalid_automatic'].includes(code ?? '') && op === 'configure')
            throw new AgentError(
                'companion',
                'The companion on this computer is from an earlier version. Copy the setup instructions again and paste them into your agent.',
                code
            );
        throw new AgentError(
            'companion',
            code?.replace(/_/g, ' ') ?? 'The agent is not reachable on this computer.',
            code
        );
    }
    return reply.result;
}
export const findRequest = (): Promise<LiveRequest> => native('hello', {});

/** The control credential stays in the extension. It is never shown or given to the agent. */
export async function callCompanion(
    op: string,
    args: Record<string, unknown> = {},
    transport?: Transport
): Promise<LiveState> {
    const saved = await readConnection();
    if (!saved && op !== 'pair') throw new AgentError('unapproved', 'Connect your agent first.');
    const route = transport ?? (saved?.relay ? viaRelay : once);
    const { auth, ...snapshot } = await native(op, args, saved?.auth, route);
    if (op === 'pair')
        await chrome.storage.local.set({
            [connection]: { auth, ...(route === viaRelay ? { relay: true } : {}) } as Connection,
        });
    else if (op === 'revoke') await chrome.storage.local.remove(connection);
    else if (op === 'configure') {
        const { paused, ...grant } = args.profile as LiveGrant;
        await chrome.storage.local.set({ [connection]: { ...saved, grant } });
    } else if (snapshot.grant && !isApproved(snapshot.grant, saved?.grant))
        throw new AgentError(
            'unapproved',
            'The permissions were changed outside this wallet. Approve the connection again.'
        );
    return snapshot;
}

/** Ask whether anything needs attention. Cheap enough to repeat every second. */
export async function watchCompanion(transport: Transport): Promise<{ epoch: number; paused: boolean; open: boolean }> {
    return native('watch', {}, (await readConnection())?.auth, transport);
}

/** One payment at a time across the wallet window and the background, so neither can sign what the other handles. */
export const exclusive = <T>(task: () => Promise<T>): Promise<T> =>
    navigator.locks.request('agentWalletPayment', task) as Promise<T>;

export function parseRecipients(text: string) {
    const list = text
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((value) => {
            try {
                return AccountAddress.fromBase58(value).address;
            } catch {
                throw new Error(`This is not a Concordium address: ${value}`);
            }
        });
    if (!list.length) throw new Error('Add at least one recipient or allow any recipient.');
    return list;
}

/** Build the transfer only from the order on screen. The agent cannot supply a payload, a memo or a contract call. */
export function paymentTransaction(order: Pick<LiveOrder, 'asset' | 'decimals' | 'amount' | 'payTo'>): {
    type: AccountTransactionType;
    payload: AccountTransactionInput;
} {
    const recipient = AccountAddress.fromBase58(order.payTo);
    if (order.asset === 'CCD')
        return {
            type: AccountTransactionType.Transfer,
            payload: { amount: CcdAmount.fromMicroCcd(BigInt(order.amount)), toAddress: recipient },
        };
    return {
        type: AccountTransactionType.TokenUpdate,
        payload: {
            tokenId: TokenId.fromString(order.asset),
            operations: Cbor.encode([
                {
                    [TokenOperationType.Transfer]: {
                        amount: TokenAmount.create(BigInt(order.amount), order.decimals),
                        recipient: CborAccountAddress.fromAccountAddress(recipient),
                    },
                },
            ]),
        },
    };
}

export const tokenBalance = (info: AccountInfo, asset: string) =>
    info.accountTokens.find(({ id }) => id.toString() === asset)?.state.balance;

/** What CCD is worth at the rate that the chain itself uses for its fees. Validators update it, so it is not a market price. */
export function inEuro(microCcd: bigint, perEuro: { numerator: bigint; denominator: bigint }) {
    const cents = Number((microCcd * BigInt(10000) * perEuro.denominator) / perEuro.numerator) / 100;
    return cents < 0.5 ? 'less than €0.01' : `about €${(Math.round(cents) / 100).toFixed(2)}`;
}

export async function networkFee(client: ConcordiumGRPCClient, order: LiveOrder) {
    const { type, payload } = paymentTransaction(order);
    return convertEnergyToMicroCcd(getEnergyCost(type, payload), await client.getBlockChainParameters());
}

/** The agent sees the fee in its budget. So it does not ask for a payment that only the fee takes above a limit. */
export async function reportFees(client: ConcordiumGRPCClient, { payer, rules }: LiveGrant, transport?: Transport) {
    const parameters = await client.getBlockChainParameters();
    const values = Object.entries(rules.assets).map(([asset, { decimals, per }]) => {
        // The largest amount, because a longer number costs a little more.
        const amount = per === '0' ? '1' : per;
        const { type, payload } = paymentTransaction({ asset, decimals, amount, payTo: payer });
        const fee = convertEnergyToMicroCcd(getEnergyCost(type, payload), parameters);
        return [asset, fee.microCcdAmount.toString()];
    });
    await callCompanion('fees', { values: Object.fromEntries(values) }, transport);
}

/** Checks that the wallet makes itself, right before it signs. Do not rely on the companion for these. */
export async function preflight(
    client: ConcordiumGRPCClient,
    genesisHash: string,
    payer: string,
    order: LiveOrder,
    fee: CcdAmount.Type,
    { rules }: LiveGrant
) {
    if (order.network !== genesisHash) throw new Error('This payment belongs to another network.');
    if (order.payer !== payer) throw new Error('This payment belongs to another account.');
    if (order.status !== 'pending' || order.expires <= Date.now()) throw new Error('This request has expired.');
    if (order.asset === 'CCD' && order.decimals !== 6) throw new Error('Unexpected token precision.');
    const caps = Object.entries(rules.assets).find(([asset]) => asset === order.asset)?.[1];
    if (!caps || caps.decimals !== order.decimals || BigInt(order.amount) > BigInt(caps.per))
        throw refusal('This payment is above the limit you approved.', 'over_limit');
    if (rules.expires && rules.expires <= Date.now()) throw new Error('The access you approved has ended.');
    const sender = AccountAddress.fromBase58(payer);
    const recipient = AccountAddress.fromBase58(order.payTo);
    if (AccountAddress.isAlias(sender, recipient)) throw new Error('The payer and the recipient are the same account.');
    if (
        rules.recipients &&
        !rules.recipients.some((r) => AccountAddress.isAlias(AccountAddress.fromBase58(r), recipient))
    )
        throw refusal('You have not allowed this recipient.', 'unknown_recipient');
    const { genesisBlock } = await client.getConsensusStatus();
    if (genesisBlock.toString() !== genesisHash) throw new Error('The node is on another network.');
    try {
        await client.getAccountInfo(recipient);
    } catch (e) {
        if ((e as { code?: string }).code !== 'NOT_FOUND')
            throw new Error('The recipient account could not be checked. Try again in a moment.');
        throw refusal('The recipient account could not be found on this network.', 'unknown_recipient');
    }
    const account = await client.getAccountInfo(sender);
    const ccd = fee.microCcdAmount + (order.asset === 'CCD' ? BigInt(order.amount) : BigInt(0));
    if (account.accountAvailableBalance.microCcdAmount < ccd)
        throw refusal('Insufficient CCD for the payment and the network fee.', 'insufficient_funds');
    if (order.asset === 'CCD') return;
    const balance = tokenBalance(account, order.asset);
    if (!balance || balance.decimals !== order.decimals)
        throw refusal('The payer does not hold this token.', 'insufficient_funds');
    if (balance.value < BigInt(order.amount)) throw refusal('Insufficient token balance.', 'insufficient_funds');
}

const ledger = 'agentWalletAutomaticV1';
type Spent = {
    id: string;
    order: string;
    asset: string;
    amount: string;
    fee: string;
    day: string;
    /** Set right before the transaction is broadcast. */
    hash?: string;
    expiry?: number;
};
type Ledger = Record<string, Spent[]>;
const editLedger = <T>(edit: (books: Ledger) => T): Promise<T> =>
    navigator.locks.request('agentWalletLedger', async () => {
        const books: Ledger = (await chrome.storage.local.get(ledger))[ledger] ?? {};
        const result = edit(books);
        await chrome.storage.local.set({ [ledger]: books });
        return result;
    }) as Promise<T>;
const sum = (list: Spent[], pick: (s: Spent) => string) => list.reduce((n, s) => n + BigInt(pick(s)), BigInt(0));

/**
 * Nobody looks at an automatic payment before it is signed. So the wallet keeps its own record of what it paid that way
 * and enforces the limits itself, even if another program rewrites the journal of the companion.
 */
export const reserve = (order: LiveOrder, fee: CcdAmount.Type, { rules, network, payer }: LiveGrant) =>
    editLedger((books) => {
        const key = `${network}:${payer}`;
        const paid = books[key] ?? [];
        if (paid.some((s) => s.id === order.id || s.order === order.order))
            throw refusal('This order was already paid automatically.', 'over_limit');
        const entry: Spent = {
            id: order.id,
            order: order.order,
            asset: order.asset,
            amount: order.amount,
            fee: fee.microCcdAmount.toString(),
            day: new Date().toISOString().slice(0, 10),
        };
        const all = [...paid, entry];
        const today = all.filter((s) => s.day === entry.day);
        [order.asset, 'CCD'].forEach((asset) => {
            const caps = rules.assets[asset];
            const used = (list: Spent[]) =>
                sum(list, (s) => (s.asset === asset ? s.amount : '0')) +
                (asset === 'CCD' ? sum(list, (s) => s.fee) : BigInt(0));
            const fits = (extra: bigint) =>
                used(today) - extra <= BigInt(caps.daily) && used(all) - extra <= BigInt(caps.total);
            if (caps && fits(BigInt(0))) return;
            if (caps && asset === 'CCD' && fits(fee.microCcdAmount))
                throw refusal(
                    'The network fee takes this payment above the limit you approved.',
                    'network_fee_over_limit'
                );
            throw refusal('This payment and its network fee are above the limit you approved.', 'over_limit');
        });
        if (today.filter((s) => s.asset === order.asset).length > rules.assets[order.asset].count)
            throw refusal('The number of payments for today is used up.', 'over_limit');
        Object.assign(books, { [key]: all });
    });
/** Remember what is about to be broadcast, so nothing but this transaction can settle the entry. */
export const markSent = (id: string, hash: string, expiry: number) =>
    editLedger((books) => {
        const entry = Object.values(books)
            .flat()
            .find((s) => s.id === id);
        if (!entry || entry.hash) throw new Error('This payment has no reservation.');
        Object.assign(entry, { hash, expiry });
    });
/** The companion did not accept the reservation and nothing was signed. The request can be tried again. */
export const forget = (id: string) =>
    editLedger((books) =>
        Object.entries(books).forEach(([key, list]) =>
            Object.assign(books, { [key]: list.filter((s) => s.id !== id || s.hash) })
        )
    );
/**
 * No amount moved. The entry stays, so the same order is never signed again. The hash and the expiry come from the
 * companion, so they must be the ones that this wallet recorded itself.
 */
const giveBack = ({ id, hash, expiry }: LiveOrder, keepFee: boolean) =>
    editLedger((books) =>
        Object.values(books)
            .flat()
            .filter((s) => s.id === id && s.hash === hash && s.expiry === expiry)
            .forEach((s) => Object.assign(s, { amount: '0' }, keepFee ? {} : { fee: '0' }))
    );

/** Messages between the wallet window and the background, which holds the key while it pays automatically. */
export type AutomaticRequest =
    | { action: 'verify' | 'start'; passcode: string }
    | { action: 'status' | 'stop'; passcode?: undefined };
export type AutomaticState = { active: boolean; ended?: string; error?: string };

export type Outcome = { outcome: 'finalized' | 'rejected'; block: string } | { outcome: 'not_included'; block: null };
// Public endpoints balance requests over several nodes. Wait well past the expiry so that a
// node that lags behind cannot make a finalized payment look absent.
const absenceMargin = 300000;

async function lookup(client: ConcordiumGRPCClient, hash: string): Promise<Outcome | 'waiting' | 'absent'> {
    try {
        const status = await client.getBlockItemStatus(TransactionHash.fromHexString(hash));
        if (status.status !== TransactionStatusEnum.Finalized) return 'waiting';
        const { blockHash, summary } = status.outcome;
        // A newer protocol may add a kind this SDK cannot read. Never report that as paid.
        if (!summary) return 'waiting';
        return { outcome: isRejectTransaction(summary) ? 'rejected' : 'finalized', block: blockHash.toString() };
    } catch (e) {
        if ((e as { code?: string }).code === 'NOT_FOUND') return 'absent';
        throw e;
    }
}

/** Read the final result of a submitted payment, or undefined while it is still open. */
export async function readOutcome(
    client: ConcordiumGRPCClient,
    order: Pick<LiveOrder, 'hash' | 'expiry' | 'network'>
): Promise<Outcome | undefined> {
    if (!order.hash || !order.expiry) return undefined;
    const { genesisBlock, lastFinalizedBlock } = await client.getConsensusStatus();
    if (genesisBlock.toString() !== order.network) return undefined;
    const first = await lookup(client, order.hash);
    if (first === 'waiting') return undefined;
    if (first !== 'absent') return first;
    // An expired transaction can never be included. Only finalized chain time proves the expiry.
    const { blockSlotTime } = await client.getBlockInfo(lastFinalizedBlock);
    if (blockSlotTime.getTime() <= order.expiry + absenceMargin) return undefined;
    const second = await lookup(client, order.hash);
    if (second === 'waiting') return undefined;
    return second === 'absent' ? { outcome: 'not_included', block: null } : second;
}

/** Report the final result of a sent payment, if the chain has one. */
export async function settle(client: ConcordiumGRPCClient, order: LiveOrder, transport?: Transport) {
    const result = await readOutcome(client, order);
    if (!result) return undefined;
    const next = await callCompanion('settle', { id: order.id, ...result }, transport);
    if (result.outcome !== 'finalized') await giveBack(order, result.outcome === 'rejected');
    return next;
}
/** Give up a payment that was approved but never signed. */
export async function release(order: LiveOrder, transport?: Transport) {
    const next = await callCompanion('release', { id: order.id }, transport);
    await giveBack({ ...order, hash: undefined, expiry: undefined }, false);
    return next;
}

const site = 'https://agent-os-protocol.com/concordium-agent-wallet';
/** Everything an agent needs to install the companion. The checksum pins the exact file built with this wallet. */
export const agentInstructions = (
    extension: string,
    sha256: string
) => `Set up my Concordium Agent Wallet on this computer. Do the steps yourself. Stop only when I have to act.

1. You need to run commands on this computer itself, not in the cloud. If you cannot, tell me and stop. If your app runs commands in a sandbox, run these outside it, and ask me when that needs my approval.
2. Check for Node.js 22.16 or newer with "node --version". If it is missing, install the current LTS version from nodejs.org.
3. Download the companion, a small program that runs only on this computer. The source is open.
   ${site}/agent-companion-${sha256.slice(0, 12)}.cjs
   If that fails, use agent-companion.cjs from the "extension" folder of the wallet I downloaded.
4. Check that its SHA-256 is ${sha256}
   Never run a file with another checksum.
5. Run: node <downloaded file> setup --agent NAME --extension ${extension}
   Use your own name: claude-desktop, claude-code, chatgpt, codex, antigravity, cursor or other. This installs the companion in .concordium-agent-wallet in my home folder, connects it to my browser and adds it to your MCP settings. If it prints MCP settings, add them yourself.
6. Tell me to open the Concordium Agent Wallet in my browser, select the robot icon and follow the steps there until I select "Approve connection". Then run the "wait" command that setup printed. Repeat it until it says "Connected".
7. Tell me in plain words what you may spend. If I must restart you before you see the MCP tools, say so. Until then use: node <installed file> call TOOL JSON
   After the restart, call the MCP tool get_budget instead of "wait". Do not run setup again.

Rules from now on: payments are real. Propose one only for something I asked you to pay for. I approve it in my wallet, unless I turned on automatic payments. I do every step in the wallet myself, so never click or type there. Then check payment_status. Only "finalized" means paid. Never pay twice for the same order. Never ask for my seed phrase, passcode or private keys.`;

export async function liveInstructions() {
    const file = await (await fetch(chrome.runtime.getURL('agent-companion.cjs'))).arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', file));
    return agentInstructions(
        chrome.runtime.id,
        Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
    );
}
