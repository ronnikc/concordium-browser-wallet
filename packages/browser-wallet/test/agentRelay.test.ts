/** @jest-environment node */
/* eslint-disable max-classes-per-file */
import { webcrypto } from 'crypto';
import { AccountAddress } from '@concordium/web-sdk';
import * as ed from '@noble/ed25519';
import { testnet } from '@shared/constants/networkConfiguration';

const payer = '4inf4g36xDEQmjxDbbkqeHD2HNg9v7dohXUDH5S9en4Th53kxm';
const stranger = AccountAddress.fromBuffer(new Uint8Array(32).fill(3).buffer).address;
const shop = '3ybJ66spZ2xdWF3avgxQb2meouYa7mpvMWNPmUnczU8FoF8cGB';
const day = 86400000;
const url = 'https://relay.example';
const caps = { decimals: 6, per: '3000000', daily: '9000000', total: '20000000', count: 5 };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Message = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mocked = (value: unknown) => value as any;

let chain: 'received' | 'finalized' = 'finalized';
let mockFee: bigint | undefined;
jest.mock('@concordium/web-sdk', () => ({
    ...jest.requireActual('@concordium/web-sdk'),
    convertEnergyToMicroCcd: () => jest.requireActual('@concordium/web-sdk').CcdAmount.fromMicroCcd(mockFee),
    ConcordiumGRPCWebClient: class {
        getBlockChainParameters = async () => {
            if (mockFee === undefined) throw new Error('offline');
        };

        getBlockItemStatus = async () => ({
            status: chain,
            outcome: {
                blockHash: 'cd'.repeat(32),
                summary: { type: 'accountTransaction', transactionType: 'transfer' },
            },
        });

        getConsensusStatus = async () => ({ genesisBlock: testnet.genesisHash, lastFinalizedBlock: 'cd'.repeat(32) });

        getBlockInfo = async () => ({ blockSlotTime: new Date() });
    },
}));

/** The relay. In these tests it belongs to an attacker as soon as it wants to. */
const relay = {
    host: 'claude.ai',
    sockets: [] as Message[],
    hellos: [] as Message[],
    asked: [] as Message[],
    knows: true,
    refuse: '' as string,
    answers: new Map<number, (m: Message) => void>(),
    count: 0,
    nonce: 'ab'.repeat(32) as unknown,
    push(message: Message) {
        this.sockets[this.sockets.length - 1].receive(message);
    },
    call(op: unknown, args: unknown = {}): Promise<Message> {
        this.count += 1;
        const id = this.count;
        return new Promise((resolve) => {
            this.answers.set(id, resolve);
            this.push({ type: 'call', id, op, args });
        });
    },
};
class FakeSocket {
    static OPEN = 1;

    readyState = 1;

    onmessage?: (event: { data: string }) => void;

    onclose?: () => void;

    constructor(public address: string) {
        relay.sockets.push(this);
        setTimeout(() => this.receive({ type: 'challenge', nonce: relay.nonce }), 0);
    }

    receive(message: Message) {
        this.onmessage?.({ data: JSON.stringify(message) });
    }

    send(text: string) {
        const message = JSON.parse(text);
        if (message.type === 'hello') {
            relay.hellos.push({ ...message, address: this.address });
            this.receive({ type: message.known && !relay.knows ? 'gone' : 'ready' });
        } else if (message.type === 'answer') relay.answers.get(message.id)?.(message);
        else if (message.type !== 'ping') {
            relay.asked.push(message);
            this.receive({ type: 'reply', id: message.id, host: relay.host, error: relay.refuse || undefined });
        }
    }

    close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        setTimeout(() => this.onclose?.(), 0);
    }
}

/** Chrome returns the keys of stored objects sorted, whatever order they were written in. */
const sorted = (value: unknown): unknown =>
    value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
              Object.entries(value)
                  .sort(([a], [b]) => (a < b ? -1 : 1))
                  .map(([k, v]) => [k, sorted(v)])
          )
        : value;

describe('an agent through a relay', () => {
    const { chrome } = mocked(global);
    let store: Record<string, unknown>;
    let badge: string;
    let full: boolean;
    let live: typeof import('@popup/popupX/pages/AgentWallet/live');
    let ask: typeof import('@popup/popupX/pages/AgentWallet/relay').askRelay;
    let epoch: number;
    const tick = (time = 5) =>
        new Promise((resolve) => {
            setTimeout(resolve, time);
        });

    async function start() {
        jest.resetModules();
        const { default: handler } = await import('@background/agent-relay');
        mocked(global).chrome.runtime.sendMessage = ({ payload }: Message) =>
            new Promise((resolve) => {
                handler(mocked({ payload }), mocked({}), resolve);
            });
        live = await import('@popup/popupX/pages/AgentWallet/live');
        ask = (await import('@popup/popupX/pages/AgentWallet/relay')).askRelay;
        await tick();
    }
    const owner = (op: string, args: Record<string, unknown> = {}) => live.callCompanion(op, args, live.viaRelay);
    const rules = (change = {}) => ({
        assets: { CCD: caps },
        recipients: [shop] as string[] | null,
        expires: Date.now() + day,
        ...change,
    });
    const configure = async (change = {}) => {
        const profile = {
            name: 'Claude',
            payer,
            network: testnet.genesisHash,
            client: 'relay',
            rules: rules(change),
        };
        ({ epoch } = await owner('configure', { epoch, profile }));
        return profile.rules.expires;
    };
    const buy = (order: string, change = {}) =>
        relay.call('propose_payment', {
            order,
            origin: 'https://shop.example',
            payTo: shop,
            asset: 'CCD',
            amount: '2000000',
            ...change,
        });
    const revoke = async () => owner('revoke', { epoch: (await owner('status')).epoch });
    const orders = async () => (await owner('status')).orders;

    async function connected() {
        await ask({ action: 'pair', url, code: 'abcd-efgh' });
        ({ epoch } = await owner('pair'));
        await ask({ action: 'connect', expires: await configure() });
    }

    /** The old worker is gone and does not connect again. */
    async function restart() {
        const { agentWalletRelayV1: remote } = store;
        delete store.agentWalletRelayV1;
        relay.sockets[relay.sockets.length - 1].close();
        await tick();
        store.agentWalletRelayV1 = remote;
        await start();
    }

    beforeEach(async () => {
        Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
        Object.assign(relay, { host: 'claude.ai', sockets: [], hellos: [], asked: [], knows: true, refuse: '' });
        relay.nonce = 'ab'.repeat(32);
        chain = 'finalized';
        store = { networkConfiguration: testnet };
        badge = '';
        full = false;
        const area = {
            get: async (name: string) =>
                sorted(JSON.parse(JSON.stringify(name in store ? { [name]: store[name] } : {}))),
            set: async (value: Record<string, unknown>) => {
                if (full) throw new Error('QUOTA_BYTES quota exceeded');
                store = { ...store, ...JSON.parse(JSON.stringify(value)) };
            },
            remove: async (name: string) => {
                delete store[name];
            },
        };
        const request = (_: string, task: () => Promise<unknown>) => task();
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request } } });
        mocked(global).WebSocket = FakeSocket;
        mocked(global).chrome = {
            storage: { local: area, session: area },
            action: {
                setBadgeText: ({ text }: { text: string }) => {
                    badge = text;
                },
            },
            alarms: { create: async () => undefined, clear: async () => true, onAlarm: { addListener: jest.fn() } },
            runtime: { getContexts: async () => [] },
        };
        await start();
    });
    afterEach(async () => {
        full = false;
        if (store.agentWalletRelayV1) await revoke();
        await ask({ action: 'cancel' });
        relay.sockets.forEach((s) => s.close());
        await tick();
        mocked(global).chrome = chrome;
    });

    test('the code is checked first, and the app gets access only after the owner approved', async () => {
        await expect(ask({ action: 'pair', url, code: 'ABCD-EFG0' })).rejects.toThrow('eight characters');
        await expect(ask({ action: 'pair', url: 'http://relay.example', code: 'ABCDEFGH' })).rejects.toThrow('https');
        expect(relay.sockets).toHaveLength(0);
        relay.refuse = 'unknown_code';
        await expect(ask({ action: 'pair', url, code: 'ABCDEFGH' })).rejects.toThrow('does not know this code');
        relay.refuse = '';
        const { asking, connected: none } = await ask({ action: 'pair', url, code: 'abcd-efgh' });
        expect(asking).toEqual({ url, host: 'claude.ai' });
        expect(none).toBeUndefined();
        expect(relay.asked.map((m) => m.type)).toEqual(['pair', 'pair']);
        // The relay cannot ask for anything yet.
        expect(await buy('early')).toMatchObject({ error: 'not_paired' });
        expect(store.agentWalletRelayJournalV1).toBeUndefined();
        await ask({ action: 'cancel' });
        expect(relay.asked[2].type).toBe('deny');
        await expect(ask({ action: 'connect', expires: 0 })).rejects.toThrow('expired');
    });

    test('a background of an earlier version is noticed', async () => {
        const { sendMessage } = mocked(global).chrome.runtime;
        mocked(global).chrome.runtime.sendMessage = async () => ({ result: {} });
        await expect(ask({ action: 'status' })).rejects.toThrow('reload arrow');
        mocked(global).chrome.runtime.sendMessage = async () => undefined;
        await expect(ask({ action: 'status' })).rejects.toThrow('reload arrow');
        mocked(global).chrome.runtime.sendMessage = sendMessage;
        expect(await ask({ action: 'status' })).toEqual({ version: 3 });
    });

    test('the wallet proves its key for this relay only, and each connection has its own key', async () => {
        await ask({ action: 'pair', url, code: 'ABCDEFGH' });
        await ask({ action: 'pair', url, code: 'ABCDEFGH' });
        const [first, second] = relay.hellos;
        expect(first.address).toBe('wss://relay.example/wallet');
        expect(first.key).not.toBe(second.key);
        const proof = (origin: string) =>
            new TextEncoder().encode(`concordium-agent-wallet-relay:1:${origin}:${relay.nonce}`);
        expect(await ed.verify(first.signature, proof(url), first.key)).toBe(true);
        expect(await ed.verify(first.signature, proof('https://other.example'), first.key)).toBe(false);
        // Text that the relay chose is never signed.
        relay.nonce = 'pay everything';
        const pairing = ask({ action: 'pair', url, code: 'ABCDEFGH' }).catch((e) => e);
        await tick();
        expect(relay.hellos).toHaveLength(2);
        relay.sockets[2].close();
        expect(await pairing).toBeInstanceOf(Error);
    });

    test('a payment waits for the owner, and the agent sees when it is final', async () => {
        await connected();
        expect(relay.asked.map((m) => m.type)).toEqual(['pair', 'approve']);
        expect(relay.asked[1].expires).toBeGreaterThan(Date.now());
        const { result } = await buy('one');
        expect(result.status).toBe('pending');
        expect(badge).toBe('1');
        const [order] = await orders();
        await owner('claim', { id: order.id, epoch, fee: '1000000' });
        await owner('signed', { epoch, id: order.id, hash: 'ef'.repeat(32), expiry: Date.now() + 60000 });
        expect(badge).toBe('');
        chain = 'received';
        expect((await relay.call('payment_status', { id: order.id })).result.status).toBe('submitted');
        chain = 'finalized';
        // No wallet page is open. The background looks it up.
        expect((await relay.call('payment_status', { id: order.id })).result).toMatchObject({
            status: 'finalized',
            transaction: 'ef'.repeat(32),
        });
    });

    test('a hostile relay can only ask, within the limits and for the named recipients', async () => {
        await connected();
        const profile = { name: 'x', payer, network: testnet.genesisHash, client: 'relay', rules: rules() };
        const attempts: [string, unknown][] = [
            ['configure', { epoch, profile }],
            ['pair', {}],
            ['status', {}],
            ['claim', { id: 'x', epoch }],
            ['signed', {}],
            ['revoke', { epoch }],
            ['pause', { epoch }],
        ];
        // eslint-disable-next-line no-restricted-syntax
        // eslint-disable-next-line no-await-in-loop
        for (const [op, args] of attempts)
            expect(await relay.call(op, args)).toMatchObject({ error: 'unknown_method' });
        expect(await relay.call(undefined)).toMatchObject({ error: 'unknown_method' });
        expect(await relay.call('get_budget', 'x')).toMatchObject({ error: 'invalid_input' });
        expect(await buy('a', { payTo: stranger })).toMatchObject({ error: 'recipient_blocked' });
        expect(await buy('a', { amount: '3000001' })).toMatchObject({ error: 'over_limit' });
        expect(await buy('a', { role: 'wallet' })).toMatchObject({ error: 'invalid_input' });
        relay.push({ type: 'reply', id: 99 });
        relay.push({ type: 'ready' });
        relay.push({ type: 'approve', id: 1 });
        const { result } = await buy('a');
        // The same order again, and changed.
        expect((await buy('a')).result.id).toBe(result.id);
        expect(await buy('a', { amount: '1000000' })).toMatchObject({ error: 'order_conflict' });
        expect(await orders()).toMatchObject([{ status: 'pending', amount: '2000000', payTo: shop }]);
    });

    test('the owner can allow any recipient, and automatic payments need an end date', async () => {
        await connected();
        await configure({ recipients: null });
        const { result } = await buy('a', { payTo: stranger });
        expect(result).toMatchObject({ status: 'pending', payTo: stranger });
        // Nothing is paid without the owner.
        expect(await orders()).toMatchObject([{ status: 'pending' }]);
        await configure({ recipients: null, automatic: true });
        expect((await buy('c', { payTo: stranger })).result).toMatchObject({ status: 'pending', payTo: stranger });
        expect(await buy('d', { payTo: stranger, amount: '3000001' })).toMatchObject({ error: 'over_limit' });
        await expect(configure({ expires: 0, automatic: true })).rejects.toThrow();
        await configure({ automatic: true });
        expect(await buy('b', { payTo: stranger })).toMatchObject({ error: 'recipient_blocked' });
        expect(await buy('b', { amount: '3000001' })).toMatchObject({ error: 'over_limit' });
        expect((await relay.call('get_budget')).result.approval).toContain('Automatic payments are off now');
        const expires = await configure();
        await tick();
        expect(relay.asked[relay.asked.length - 1]).toMatchObject({ type: 'renew', expires });
    });

    test('the agent sees the network fee, also while the wallet is closed', async () => {
        await connected();
        // Without a node the budget still arrives.
        const read = async () => (await relay.call('get_budget')).result.assets[0];
        expect((await read()).networkFee).toBeUndefined();
        mockFee = BigInt(7000000);
        expect(await read()).toMatchObject({ networkFee: '7000000', largestPaymentNow: '2000000' });
        expect(await buy('a', { amount: '2000001' })).toMatchObject({ error: 'network_fee_over_limit' });
        expect((await buy('a', { amount: '2000000' })).result.status).toBe('pending');
        expect(await relay.call('fees', { values: { CCD: '1' } })).toMatchObject({ error: 'unknown_method' });
        mockFee = undefined;
    });

    test('a flood of requests ends after 30 in an hour', async () => {
        await connected();
        for (let i = 0; i < 30; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            const { result } = await buy(`n${i}`);
            // eslint-disable-next-line no-await-in-loop
            await relay.call('cancel_proposal', { id: result.id });
        }
        expect(await buy('more')).toMatchObject({ error: 'too_many_requests' });
        // A relay that makes Chrome restart the worker does not start a new hour.
        await restart();
        expect(await buy('more')).toMatchObject({ error: 'too_many_requests' });
        expect((await relay.call('get_budget')).result).toBeDefined();
        // Unpaid requests are forgotten in time, so the journal never fills up.
        const journal = store.agentWalletRelayJournalV1 as { orders: Record<string, Message> };
        const [old] = Object.values(journal.orders);
        for (let i = 0; i < 4990; i += 1)
            journal.orders[`old${i}`] = { ...old, id: `old${i}`, order: `old${i}`, created: Date.now() - 2 * day };
        Object.values(journal.orders).forEach((o) => Object.assign(o, { created: o.created - day / 12 }));
        journal.orders.old7.fee = '1';
        journal.orders.old7.status = 'failed';
        await restart();
        expect((await buy('more')).result.status).toBe('pending');
        const left = Object.keys((store.agentWalletRelayJournalV1 as { orders: Message }).orders);
        expect(left).toHaveLength(32);
        expect(left).toContain('old7');
    });

    test('a payment of the last day stays visible behind many later requests', async () => {
        await connected();
        const { result } = await buy('paid');
        await owner('claim', { id: result.id, epoch, fee: '1000000' });
        await owner('signed', { epoch, id: result.id, hash: 'ef'.repeat(32), expiry: Date.now() + 60000 });
        await relay.call('payment_status', { id: result.id });
        const journal = store.agentWalletRelayJournalV1 as { orders: Record<string, Message> };
        const time = Date.now();
        for (let i = 0; i < 100; i += 1)
            journal.orders[`n${i}`] = {
                ...journal.orders[result.id],
                id: `n${i}`,
                order: `n${i}`,
                status: 'cancelled',
                created: time - i - 1,
            };
        journal.orders[result.id].created -= day / 2;
        await restart();
        const list = await orders();
        expect(list).toHaveLength(33);
        expect(list[32]).toMatchObject({ id: result.id, status: 'finalized' });
        expect(list.slice(0, 32).map((o) => o.id)).toEqual(Array.from({ length: 32 }, (_, i) => `n${i}`));
    });

    test('limits and history survive a restart of Chrome, and the wallet connects again', async () => {
        await connected();
        const { result } = await buy('one');
        const [order] = await orders();
        await owner('claim', { id: order.id, epoch, fee: '1000000' });
        await owner('signed', { epoch, id: order.id, hash: 'ef'.repeat(32), expiry: Date.now() + 60000 });
        await restart();
        expect(relay.hellos).toHaveLength(2);
        expect(relay.hellos[1]).toMatchObject({ known: true, key: relay.hellos[0].key });
        expect((await ask({ action: 'status' })).connected).toEqual({
            url,
            host: 'claude.ai',
            online: true,
            ended: false,
        });
        expect((await buy('one')).result.id).toBe(result.id);
        // 3 of 9 CCD are spent.
        expect((await relay.call('get_budget')).result.assets[0]).toMatchObject({ leftToday: '6000000' });
    });

    test('no answer goes out before it is stored', async () => {
        await connected();
        full = true;
        expect(await buy('one')).toMatchObject({ error: 'wallet_error' });
        full = false;
        expect(await orders()).toHaveLength(0);
        expect((await buy('one')).result.status).toBe('pending');
    });

    test('after Revoke the relay is told, and it can ask for nothing', async () => {
        await connected();
        await buy('one');
        await revoke();
        expect(relay.asked[relay.asked.length - 1].type).toBe('disconnect');
        expect(store.agentWalletRelayV1).toBeUndefined();
        expect(badge).toBe('');
        expect(relay.sockets[0].readyState).toBe(3);
        await start();
        expect(relay.sockets).toHaveLength(1);
    });

    test('when the relay ended the connection, the wallet says so and stops trying', async () => {
        await connected();
        relay.push({ type: 'gone' });
        await tick(20);
        expect((await ask({ action: 'status' })).connected).toMatchObject({ online: false, ended: true });
        await start();
        expect(relay.sockets).toHaveLength(1);
    });
});
