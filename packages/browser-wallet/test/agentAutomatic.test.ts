/** @jest-environment node */
import { webcrypto } from 'crypto';
import { AccountAddress, ConcordiumHdWallet } from '@concordium/web-sdk';
import { Cbor, TokenAmount, TokenId } from '@concordium/web-sdk/plt';
import { generateMnemonic, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { mainnet, testnet } from '@shared/constants/networkConfiguration';

const payer = '4inf4g36xDEQmjxDbbkqeHD2HNg9v7dohXUDH5S9en4Th53kxm';
const owner = AccountAddress.fromBuffer(new Uint8Array(32).fill(3).buffer).address;
const shop = '3ybJ66spZ2xdWF3avgxQb2meouYa7mpvMWNPmUnczU8FoF8cGB';
const passcode = 'Test-pass-123!';
const day = 86400000;
const caps = { decimals: 6, per: '3000000', daily: '9000000', total: '20000000', count: 5 };

type Sent = { hash: string; nonce: bigint; amount: bigint; to: string } | { token: string; operations: unknown };
/** The part of a node that the signer talks to. */
const node = {
    sent: [] as Sent[],
    balance: BigInt(100000000),
    fee: BigInt(1000000),
    tokens: [] as unknown[],
    missing: false,
    down: false,
    result: 'transfer' as 'transfer' | 'failed' | 'open' | 'lost',
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mocked = (value: unknown) => value as any;
const notFound = () => Object.assign(new Error('not found'), { code: 'NOT_FOUND' });

jest.mock('wallet-common-helpers', () => ({
    ...jest.requireActual('wallet-common-helpers'),
    sleep: () =>
        new Promise((resolve) => {
            setTimeout(resolve, 5);
        }),
}));
jest.mock('@concordium/web-sdk', () => {
    const sdk = jest.requireActual('@concordium/web-sdk');
    class ConcordiumGRPCWebClient {
        check = () => {
            if (node.down) throw new Error('offline');
        };

        getConsensusStatus = async () => ({ genesisBlock: testnet.genesisHash, lastFinalizedBlock: 'cd'.repeat(32) });

        getBlockInfo = async () => ({ blockSlotTime: new Date() });

        getBlockChainParameters = async () => this.check();

        getNextAccountNonce = async () => ({ nonce: { value: BigInt(node.sent.length + 1) } });

        getAccountInfo = async (address: AccountAddress.Type) => {
            if (address.address === shop && node.missing) throw notFound();
            return { accountAvailableBalance: sdk.CcdAmount.fromMicroCcd(node.balance), accountTokens: node.tokens };
        };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sendAccountTransaction = async (transaction: any, signature: any) => {
            const { tokenId, operations } = transaction.payload;
            if (tokenId) {
                node.sent.push({ token: tokenId.toString(), operations });
                return true;
            }
            node.sent.push({
                hash: sdk.getAccountTransactionHash(transaction, signature),
                nonce: transaction.header.nonce.value,
                amount: transaction.payload.amount.microCcdAmount,
                to: transaction.payload.toAddress.address,
            });
            if (node.result === 'lost') throw new Error('connection lost');
            return true;
        };

        getBlockItemStatus = async () => {
            if (node.result === 'open') return { status: 'received' };
            const transactionType = node.result === 'failed' ? 'failed' : 'transfer';
            const summary = { type: 'accountTransaction', transactionType };
            return { status: 'finalized', outcome: { blockHash: 'cd'.repeat(32), summary } };
        };
    }
    return {
        ...sdk,
        ConcordiumGRPCWebClient,
        convertEnergyToMicroCcd: () => sdk.CcdAmount.fromMicroCcd(node.fee),
    };
});

/** The real companion, in this process, with its journal in memory. */
function companion() {
    // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
    const { service } = require('../agent-companion/live-service.cjs');
    const disk = { text: 'null' };
    const open = () =>
        service({
            client: 'did:key:z',
            load: () => JSON.parse(disk.text),
            save: (s: unknown) => {
                disk.text = JSON.stringify(s);
            },
        });
    let app = open();
    return {
        reachable: true,
        dispatch: (request: unknown) =>
            app.dispatch(request).then(
                (result: unknown) => ({ result }),
                (e: Error) => ({ error: e.message })
            ),
        /** Another program rewrites the journal and restarts the companion. */
        rewrite(edit: (journal: Record<string, unknown>) => void) {
            const journal = JSON.parse(disk.text);
            edit(journal);
            disk.text = JSON.stringify(journal);
            app = open();
        },
    };
}

describe('automatic agent payments', () => {
    const { chrome } = mocked(global);
    let app: ReturnType<typeof companion>;
    let store: Record<string, unknown>;
    let windows: unknown[];
    let badge: string;
    let live: typeof import('@popup/popupX/pages/AgentWallet/live');
    let memory: typeof import('@background/memory-store');
    let ask: (request: unknown) => Promise<{ active: boolean; ended?: string; error?: string }>;
    let key: string;
    let encrypted: unknown;
    let epoch: number;

    beforeAll(async () => {
        Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
        const { encrypt } = await import('@shared/utils/crypto');
        const phrase = generateMnemonic(wordlist, 256);
        encrypted = await encrypt(phrase, passcode);
        const seed = Buffer.from(mnemonicToSeedSync(phrase)).toString('hex');
        key = ConcordiumHdWallet.fromHex(seed, 'Testnet').getAccountSigningKey(0, 0, 1).toString('hex');
    });
    const agent = async (op: string, args: unknown = {}) => app.dispatch({ role: 'agent', op, args });
    const buy = async (order: string, amount = '2000000', asset = 'CCD', payTo = shop) => {
        const { result, error } = await agent('propose_payment', {
            order,
            origin: 'https://shop.example',
            payTo,
            asset,
            amount,
        });
        if (error) throw new Error(error);
        return result.id as string;
    };
    const status = async (id: string) => (await agent('payment_status', { id })).result;
    async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
        for (let i = 0; ; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            const value = await read();
            if (done(value) || i > 400) return value;
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => {
                setTimeout(resolve, 5);
            });
        }
    }
    const settled = (id: string) =>
        until(
            () => status(id),
            (o) => !['pending', 'approved', 'submitted'].includes(o.status)
        );
    const ends = () =>
        until(
            () => ask({ action: 'status' }),
            (s) => !s.active
        );
    const grant = (rules = {}) => ({
        name: 'Claude',
        payer,
        network: testnet.genesisHash,
        client: 'did:key:z',
        rules: { assets: { CCD: caps }, recipients: [shop], expires: Date.now() + day, automatic: true, ...rules },
    });
    async function allow(rules = {}) {
        ({ epoch } = await live.callCompanion('configure', { epoch, profile: grant(rules) }));
    }

    beforeEach(async () => {
        jest.resetModules();
        Object.assign(node, { sent: [], balance: BigInt(100000000), fee: BigInt(1000000), missing: false, tokens: [] });
        Object.assign(node, { down: false, result: 'transfer' });
        app = companion();
        windows = [{}];
        const credential = (address: string, credNumber: number) => ({
            address,
            credNumber,
            identityIndex: 0,
            providerIndex: 0,
            status: 'confirmed',
        });
        store = {
            seedPhrase: encrypted,
            networkConfiguration: testnet,
            identities: { [testnet.genesisHash]: [{ index: 0, providerIndex: 0, status: 'confirmed' }] },
            credentials: { [testnet.genesisHash]: [credential(owner, 0), credential(payer, 1)] },
        };
        const area = {
            // Chrome stores copies.
            get: async (name: string) => JSON.parse(JSON.stringify(name in store ? { [name]: store[name] } : {})),
            set: async (value: Record<string, unknown>) => {
                store = { ...store, ...JSON.parse(JSON.stringify(value)) };
            },
            remove: async (name: string) => {
                delete store[name];
            },
        };
        const send = async (message: Record<string, unknown>) => {
            if (!app.reachable) throw new Error('no host');
            return app.dispatch({ role: 'wallet', ...message });
        };
        const connectNative = () => {
            const listeners: ((reply: unknown) => void)[] = [];
            const gone: (() => void)[] = [];
            return {
                onMessage: { addListener: (f: (reply: unknown) => void) => listeners.push(f) },
                onDisconnect: { addListener: (f: () => void) => gone.push(f) },
                postMessage: (message: Record<string, unknown>) =>
                    send(message).then(
                        (reply) => listeners.forEach((f) => f(reply)),
                        () => gone.forEach((f) => f())
                    ),
                disconnect: () => undefined,
            };
        };
        mocked(global).chrome = {
            storage: { local: area, session: area },
            action: {
                setBadgeText: ({ text }: { text: string }) => {
                    badge = text;
                },
            },
            runtime: {
                sendNativeMessage: (_: string, message: Record<string, unknown>) => send(message),
                connectNative,
                getContexts: async () => windows,
            },
        };
        const queues: Record<string, Promise<unknown>> = {};
        const request = (name: string, task: () => Promise<unknown>) => {
            const next = (queues[name] ?? Promise.resolve()).then(task);
            queues[name] = next.catch(() => undefined);
            return next;
        };
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request } } });
        live = await import('@popup/popupX/pages/AgentWallet/live');
        memory = await import('@background/memory-store');
        const { default: handler } = await import('@background/agent-wallet');
        ask = (payload) =>
            new Promise((resolve) => {
                handler(mocked({ payload }), mocked({}), resolve);
            });
        ({ epoch } = await live.callCompanion('pair'));
        await allow();
    });
    afterEach(async () => {
        await ask({ action: 'stop' });
        mocked(global).chrome = chrome;
    });
    const turnOn = async () => expect(await ask({ action: 'start', passcode })).toMatchObject({ active: true });

    test('pays within the limits without a click, and only after the owner turned it on', async () => {
        const id = await buy('one');
        expect((await status(id)).status).toBe('pending');
        expect(await ask({ action: 'verify', passcode: 'wrong' })).toEqual({
            active: false,
            error: 'Incorrect passcode.',
        });
        expect((await ask({ action: 'start', passcode: 'wrong' })).active).toBe(false);
        await turnOn();
        expect(badge).toBe('AUTO');
        const paid = await settled(id);
        expect(paid).toMatchObject({ status: 'finalized', networkFee: '1000000' });
        expect(node.sent).toEqual([{ hash: paid.transaction, nonce: BigInt(1), amount: BigInt(2000000), to: shop }]);
        const second = await settled(await buy('two'));
        expect(second.status).toBe('finalized');
        expect(node.sent[1]).toMatchObject({ nonce: BigInt(2) });
        // Asking again for a paid order returns the same payment.
        expect((await status(await buy('one'))).transaction).toBe(paid.transaction);
        expect(node.sent).toHaveLength(2);
        // The key is in no storage.
        expect(JSON.stringify(store)).not.toContain(key);
    });

    test('pays any account if the owner allowed that, and still only within the limits', async () => {
        await allow({ recipients: null });
        await turnOn();
        expect((await settled(await buy('one', '2000000', 'CCD', owner))).status).toBe('finalized');
        expect(node.sent).toMatchObject([{ to: owner, amount: BigInt(2000000) }]);
        await expect(buy('two', '3000001', 'CCD', owner)).rejects.toThrow();
        node.fee = BigInt(7000000);
        expect(await settled(await buy('three', '2000000', 'CCD', owner))).toMatchObject({
            reason: 'network_fee_over_limit',
        });
        expect(node.sent).toHaveLength(1);
    });

    test('the network fee counts, and the limit refuses what does not fit', async () => {
        node.fee = BigInt(3000000);
        await turnOn();
        expect((await settled(await buy('one'))).status).toBe('finalized');
        // The fee rises after the wallet reported it. The exact one counts.
        node.fee = BigInt(3500000);
        const refused = await settled(await buy('two', '1000000'));
        expect(refused).toMatchObject({ status: 'declined', reason: 'network_fee_over_limit' });
        expect(node.sent).toHaveLength(1);
        // It continues with a payment that fits.
        node.fee = BigInt(3000000);
        expect((await settled(await buy('three', '1000000'))).status).toBe('finalized');
    });

    test('pays a token within its own limits, and the fee within the CCD limits', async () => {
        const euro = { decimals: 2, per: '500', daily: '800', total: '1000', count: 5 };
        node.fee = BigInt(4000000);
        node.tokens = [{ id: TokenId.fromString('EURX'), state: { balance: TokenAmount.create(BigInt(700), 2) } }];
        await allow({ assets: { CCD: caps, EURX: euro } });
        await turnOn();
        expect((await settled(await buy('one', '500', 'EURX'))).status).toBe('finalized');
        expect(node.sent).toHaveLength(1);
        const [sent] = node.sent as { token: string; operations: Cbor.Type }[];
        expect(sent.token).toBe('EURX');
        const [{ transfer }] = mocked(Cbor.decode(sent.operations, 'TokenOperation[]'));
        expect(transfer.amount.toString()).toBe('5.00');
        expect(transfer.recipient.address.address).toBe(shop);
        await expect(buy('two', '400', 'EURX')).rejects.toThrow('over_limit');
        // Two fees fit in the 9 CCD of today, a third does not.
        expect((await settled(await buy('three', '100', 'EURX'))).status).toBe('finalized');
        await expect(buy('four', '100', 'EURX')).rejects.toThrow('network_fee_over_limit');
        expect(node.sent).toHaveLength(2);
    });

    test('tells the agent the network fee and the largest payment that fits with it', async () => {
        node.fee = BigInt(7000000);
        await turnOn();
        const read = async () => (await agent('get_budget')).result.assets[0];
        const budget = await until(read, (b) => Boolean(b.networkFee));
        expect(budget).toMatchObject({ leftToday: '9000000', networkFee: '7000000', largestPaymentNow: '2000000' });
        await expect(buy('one', '2000001')).rejects.toThrow('network_fee_over_limit');
        expect((await settled(await buy('one', '2000000'))).status).toBe('finalized');
        expect(await read()).toMatchObject({ leftToday: '0', largestPaymentNow: '0' });
    });

    test('still pays and refuses with a companion from before the fee was reported', async () => {
        const { dispatch } = app;
        app.dispatch = async (request) => {
            const { op, args } = mocked(request);
            if (op === 'fees') return { error: 'stale_review' };
            if (args?.reason === 'network_fee_over_limit') return { error: 'invalid_reason' };
            return dispatch(request);
        };
        await turnOn();
        expect((await settled(await buy('one'))).status).toBe('finalized');
        node.fee = BigInt(7000000);
        expect(await settled(await buy('two'))).toMatchObject({ status: 'declined', reason: 'over_limit' });
        expect(await ask({ action: 'status' })).toMatchObject({ active: true });
        expect(node.sent).toHaveLength(1);
    });

    test('a rewritten companion journal cannot raise what the wallet spends', async () => {
        await turnOn();
        // Forget everything that was spent, again and again.
        for (let i = 0; i < 6; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            await settled(await buy(`order-${i}`));
            app.rewrite((journal) => Object.assign(journal, { accounts: {}, orders: {} }));
        }
        // Three times 2 CCD and a fee of 1 CCD fill the daily limit of 9 CCD.
        expect(node.sent).toHaveLength(3);
        // The same order is never paid twice either.
        expect(await settled(await buy('order-0'))).toMatchObject({ status: 'declined' });
        expect(node.sent).toHaveLength(3);
    });

    test('a false expiry or hash cannot win back the limit of a payment that was sent', async () => {
        node.result = 'open';
        await turnOn();
        const id = await buy('one');
        await until(
            () => node.sent.length,
            (n) => n === 1
        );
        const spent = () => mocked(store.agentWalletAutomaticV1)[`${testnet.genesisHash}:${payer}`][0];
        await ask({ action: 'stop' });
        const change = (order: Record<string, unknown>) =>
            app.rewrite((journal) => {
                Object.assign(mocked(journal.orders)[id], order);
                const books = Object.values(mocked(journal.accounts))[0];
                Object.assign(mocked(books).CCD, { spent: '19000000', today: '9000000' });
            });
        change({ status: 'submitted', hash: 'ab'.repeat(32) });
        node.result = 'failed';
        const { orders } = await live.callCompanion('status');
        const { ConcordiumGRPCWebClient } = await import('@concordium/web-sdk');
        await live.settle(new ConcordiumGRPCWebClient('', 0), orders[0]);
        expect(spent()).toMatchObject({ amount: '2000000', fee: '1000000' });
        change({ status: 'approved', hash: undefined, expiry: undefined });
        await live.release((await live.callCompanion('status')).orders[0]);
        expect(spent()).toMatchObject({ amount: '2000000', fee: '1000000' });
    });

    test('changed permissions stop everything', async () => {
        await turnOn();
        app.rewrite((journal) => {
            mocked(journal.grant).rules.recipients = [owner];
        });
        await agent('propose_payment', {
            order: 'x',
            origin: 'https://shop.example',
            payTo: owner,
            asset: 'CCD',
            amount: '1',
        });
        expect((await ends()).ended).toContain('changed outside');
        expect(node.sent).toHaveLength(0);
        expect(badge).toBe('');
    });

    test('pause, a new network, the end date and a manual grant end the session', async () => {
        await turnOn();
        await live.callCompanion('lock');
        expect((await ends()).ended).toContain('changed');
        expect((await ask({ action: 'start', passcode })).error).toContain('not allowed');
        ({ epoch } = await live.callCompanion('status'));
        await allow({ expires: Date.now() + 300 });
        await turnOn();
        expect((await ends()).ended).toContain('ended');
        ({ epoch } = await live.callCompanion('status'));
        await allow();
        await turnOn();
        store.networkConfiguration = mainnet;
        expect((await ends()).ended).toContain('another network');
        expect((await ask({ action: 'start', passcode })).error).toContain('another network');
        store.networkConfiguration = testnet;
        await allow({ automatic: false });
        expect((await ask({ action: 'start', passcode })).error).toContain('not allowed');
        await allow();
        mocked(store.credentials)[testnet.genesisHash].shift();
        expect((await ask({ action: 'start', passcode })).error).toContain('separate account');
    });

    test('a stop between the reservation and the signature sends nothing', async () => {
        await turnOn();
        const { dispatch } = app;
        app.dispatch = async (request) => {
            const reply = await dispatch(request);
            if (mocked(request).op === 'claim') await ask({ action: 'stop' });
            return reply;
        };
        const id = await buy('one');
        expect(await settled(id)).toMatchObject({ status: 'failed', reason: 'not_signed' });
        expect(node.sent).toHaveLength(0);
        expect((await agent('get_budget')).result.assets[0].leftToday).toBe('9000000');
    });

    test('refuses what cannot succeed and waits for a node that is down', async () => {
        node.balance = BigInt(2500000);
        await turnOn();
        expect(await settled(await buy('poor'))).toMatchObject({ status: 'declined', reason: 'insufficient_funds' });
        node.balance = BigInt(100000000);
        node.missing = true;
        expect(await settled(await buy('ghost'))).toMatchObject({ status: 'declined', reason: 'unknown_recipient' });
        node.missing = false;
        node.down = true;
        const id = await buy('later');
        await new Promise((resolve) => {
            setTimeout(resolve, 100);
        });
        expect((await status(id)).status).toBe('pending');
        node.down = false;
        expect((await settled(id)).status).toBe('finalized');
        expect(node.sent).toHaveLength(1);
    });

    test('a lost reply is settled from the chain and never sent again', async () => {
        node.result = 'lost';
        await turnOn();
        expect((await settled(await buy('lost'))).status).toBe('finalized');
        node.result = 'failed';
        expect(await settled(await buy('rejected'))).toMatchObject({ status: 'failed', reason: 'rejected' });
        expect(node.sent).toHaveLength(2);
        // The rejected payment still cost its fee: 9 − 2 − 1 − 1.
        expect((await agent('get_budget')).result.assets[0].leftToday).toBe('5000000');
    });

    test('a companion that was away for a moment does not end the session', async () => {
        await turnOn();
        app.reachable = false;
        await new Promise((resolve) => {
            setTimeout(resolve, 60);
        });
        app.reachable = true;
        expect((await settled(await buy('back'))).status).toBe('finalized');
    });

    test('forgets the passcode after the wallet was closed, and keeps paying', async () => {
        const store30 = memory.memoryStoreAccess(memory.MemoryStoreKeys.Passcode);
        store30.set(passcode);
        await turnOn();
        windows = [];
        const now = Date.now();
        const clock = jest.spyOn(Date, 'now');
        clock.mockReturnValue(now + 20000);
        await new Promise((resolve) => {
            setTimeout(resolve, 60);
        });
        expect(store30.get()).toBe(passcode);
        clock.mockReturnValue(now + 31000);
        expect(
            await until(
                () => store30.get(),
                (v) => !v
            )
        ).toBe('');
        expect((await settled(await buy('closed'))).status).toBe('finalized');
        clock.mockRestore();
    });
});
