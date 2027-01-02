import { execFileSync } from 'child_process';
import { webcrypto } from 'crypto';
import path from 'path';
import { AccountAddress, AccountTransactionType, CcdAmount, ConcordiumGRPCClient } from '@concordium/web-sdk';
import { parseTokenUpdatePayload } from '@concordium/web-sdk/plt';
import {
    agentInstructions,
    callCompanion,
    inEuro,
    LiveGrant,
    LiveOrder,
    parseRecipients,
    paymentTransaction,
    preflight,
    readOutcome,
} from '@popup/popupX/pages/AgentWallet/live';
import { fromUnits, toUnits } from '@popup/popupX/pages/AgentWallet/model';
import { sendTransaction } from '@popup/shared/utils/transaction-helpers';
import { mainnet, testnet } from '@shared/constants/networkConfiguration';

const payer = '4inf4g36xDEQmjxDbbkqeHD2HNg9v7dohXUDH5S9en4Th53kxm';
const shop = '3ybJ66spZ2xdWF3avgxQb2meouYa7mpvMWNPmUnczU8FoF8cGB';
const hash = 'ab'.repeat(32);
const block = 'cd'.repeat(32);
const now = Date.now();
const order: LiveOrder = {
    id: '1',
    order: 'one',
    origin: 'https://shop.example',
    payTo: shop,
    payer,
    network: mainnet.genesisHash,
    asset: 'CCD',
    decimals: 6,
    amount: '1250000',
    status: 'pending',
    created: now,
    expires: now + 600000,
};
const caps = { decimals: 6, per: '3000000', daily: '5000000', total: '9000000', count: 5 };
const fee = CcdAmount.fromMicroCcd(500000);
const node = (overrides: Record<string, unknown> = {}) =>
    ({
        getConsensusStatus: async () => ({ genesisBlock: mainnet.genesisHash, lastFinalizedBlock: block }),
        getAccountInfo: async () => ({
            accountAvailableBalance: CcdAmount.fromMicroCcd(2000000),
            accountTokens: [{ id: 'EURX', state: { balance: { value: BigInt(500), decimals: 2 } } }],
        }),
        getBlockInfo: async () => ({ blockSlotTime: new Date(now) }),
        ...overrides,
    } as unknown as ConcordiumGRPCClient);
const missing = async () => {
    throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
};

const grant: LiveGrant = {
    name: 'Claude',
    payer,
    network: mainnet.genesisHash,
    client: 'did:key:z',
    rules: { assets: { CCD: { ...caps }, EURX: { ...caps, decimals: 2 } }, recipients: [shop], expires: 0 },
};

describe('live agent payments', () => {
    // jsdom has no Web Crypto. The wallet signs with it in Chrome.
    beforeAll(() => Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true }));

    test('the transaction contains exactly the reviewed recipient, asset and amount', () => {
        const ccd = paymentTransaction(order);
        expect(ccd.type).toBe(AccountTransactionType.Transfer);
        expect(ccd.payload).toEqual({
            amount: CcdAmount.fromMicroCcd(1250000),
            toAddress: AccountAddress.fromBase58(shop),
        });
        const plt = paymentTransaction({ ...order, asset: 'EURX', decimals: 2, amount: '125' });
        expect(plt.type).toBe(AccountTransactionType.TokenUpdate);
        const { tokenId, operations } = parseTokenUpdatePayload(
            plt.payload as Parameters<typeof parseTokenUpdatePayload>[0]
        );
        expect(tokenId.toString()).toBe('EURX');
        expect(operations).toHaveLength(1);
        const { transfer } = operations[0] as unknown as {
            transfer: { amount: { value: bigint; decimals: number }; recipient: { address: AccountAddress.Type } };
        };
        expect([transfer.amount.value, transfer.amount.decimals]).toEqual([BigInt(125), 2]);
        expect(transfer.recipient.address.address).toBe(shop);
    });

    test('preflight refuses another network, payer, token precision or an unaffordable payment', async () => {
        const check = (change: Partial<LiveOrder> = {}, client = node(), genesis = mainnet.genesisHash) =>
            preflight(client, genesis, payer, { ...order, ...change }, fee, grant);
        await expect(check()).resolves.toBeUndefined();
        await expect(check({}, node(), testnet.genesisHash)).rejects.toThrow('another network');
        await expect(
            check({}, node({ getConsensusStatus: async () => ({ genesisBlock: testnet.genesisHash }) }))
        ).rejects.toThrow('node is on another network');
        await expect(check({ payer: shop })).rejects.toThrow('another account');
        await expect(check({ payTo: payer })).rejects.toThrow('same account');
        await expect(check({ expires: now - 1 })).rejects.toThrow('expired');
        await expect(check({ status: 'approved' })).rejects.toThrow('expired');
        await expect(check({ decimals: 2 })).rejects.toThrow('precision');
        await expect(check({ amount: '1500001' })).rejects.toThrow('Insufficient CCD');
        await expect(check({ amount: '1500000' })).resolves.toBeUndefined();
        await expect(check({ asset: 'EURX', decimals: 6 })).rejects.toThrow('above the limit');
        await expect(check({ asset: 'EURX', decimals: 2, amount: '501' })).rejects.toThrow('token balance');
        await expect(check({ asset: 'OTHER', decimals: 2 })).rejects.toThrow('above the limit');
        await expect(check({ asset: 'constructor' })).rejects.toThrow('above the limit');
        await expect(check({ amount: '3000001' })).rejects.toThrow('above the limit');
        const other = AccountAddress.fromBuffer(new Uint8Array(32).fill(7).buffer).address;
        await expect(check({ payTo: other })).rejects.toThrow('not allowed');
        const ended = { ...grant, rules: { ...grant.rules, expires: now - 1 } };
        await expect(preflight(node(), mainnet.genesisHash, payer, order, fee, ended)).rejects.toThrow('has ended');
        await expect(check({}, node({ getAccountInfo: missing }))).rejects.toThrow('recipient');
    });

    test('only finalized chain data settles a payment', async () => {
        const sent = { ...order, hash, expiry: now - 1000 };
        const status = (result: unknown) => node({ getBlockItemStatus: async () => result });
        const finalized = (summary: unknown) => status({ status: 'finalized', outcome: { blockHash: block, summary } });
        expect(await readOutcome(status({ status: 'received' }), sent)).toBeUndefined();
        expect(await readOutcome(status({ status: 'committed', outcomes: {} }), sent)).toBeUndefined();
        expect(await readOutcome(finalized({ type: 'accountTransaction', transactionType: 'transfer' }), sent)).toEqual(
            {
                outcome: 'finalized',
                block,
            }
        );
        expect(await readOutcome(finalized({ type: 'accountTransaction', transactionType: 'failed' }), sent)).toEqual({
            outcome: 'rejected',
            block,
        });
        expect(await readOutcome(finalized(null), sent)).toBeUndefined();
        expect(await readOutcome(finalized({}), { ...sent, network: testnet.genesisHash })).toBeUndefined();
        expect(await readOutcome(node(), order)).toBeUndefined();
        await expect(
            readOutcome(
                node({
                    getBlockItemStatus: async () => {
                        throw new Error('offline');
                    },
                }),
                sent
            )
        ).rejects.toThrow('offline');
    });

    test('an absent transaction fails only well after its expiry in finalized time', async () => {
        const absent = node({ getBlockItemStatus: missing });
        expect(await readOutcome(absent, { ...order, hash, expiry: now + 1000 })).toBeUndefined();
        expect(await readOutcome(absent, { ...order, hash, expiry: now - 299000 })).toBeUndefined();
        expect(await readOutcome(absent, { ...order, hash, expiry: now - 301000 })).toEqual({
            outcome: 'not_included',
            block: null,
        });
        const late = jest
            .fn()
            .mockImplementationOnce(missing)
            .mockResolvedValueOnce({
                status: 'finalized',
                outcome: { blockHash: block, summary: { type: 'accountTransaction', transactionType: 'transfer' } },
            });
        expect(await readOutcome(node({ getBlockItemStatus: late }), { ...order, hash, expiry: now - 301000 })).toEqual(
            { outcome: 'finalized', block }
        );
    });

    test('the hash is recorded before the node sees the transaction, and a refusal stops it', async () => {
        const { type, payload } = paymentTransaction(order);
        const transaction = {
            type,
            payload,
            header: {
                sender: AccountAddress.fromBase58(payer),
                nonce: { value: BigInt(1) },
                expiry: { expiryEpochSeconds: BigInt(Math.floor(now / 1000) + 600) },
            },
        } as unknown as Parameters<typeof sendTransaction>[1];
        const events: string[] = [];
        const client = {
            sendAccountTransaction: async () => {
                events.push('sent');
                return true;
            },
        } as unknown as ConcordiumGRPCClient;
        const result = await sendTransaction(client, transaction, '11'.repeat(32), async (value) => {
            events.push(value);
        });
        expect(events).toEqual([result, 'sent']);
        await expect(
            sendTransaction(client, transaction, '11'.repeat(32), async () => {
                throw new Error('refused');
            })
        ).rejects.toThrow('refused');
        expect(events).toHaveLength(2);
    });

    test('the wallet refuses permissions that it did not approve itself', async () => {
        const { chrome } = global as unknown as { chrome: unknown };
        let stored: Record<string, unknown> = {};
        let reported: LiveGrant | null = null;
        Object.assign(global, {
            chrome: {
                storage: {
                    local: {
                        get: async () => stored,
                        set: async (v: Record<string, unknown>) => {
                            stored = { ...stored, ...v };
                        },
                        remove: async () => {
                            stored = {};
                        },
                    },
                },
                runtime: {
                    sendNativeMessage: async (_: string, { op, auth }: { op: string; auth?: string }) => {
                        if (op !== 'pair' && auth !== 'key') return { error: 'unpaired' };
                        return { result: { ...(op === 'pair' ? { auth: 'key' } : {}), grant: reported, orders: [] } };
                    },
                },
            },
        });
        try {
            await expect(callCompanion('status')).rejects.toThrow('Connect your agent');
            expect(await callCompanion('pair')).not.toHaveProperty('auth');
            reported = { ...grant, paused: false };
            await expect(callCompanion('status')).rejects.toThrow('changed outside');
            await callCompanion('configure', { profile: grant });
            await expect(callCompanion('status')).resolves.toMatchObject({ grant: { name: 'Claude' } });
            // Chrome storage sorts keys. That is not a change.
            reported = Object.fromEntries(Object.entries(grant).reverse()) as LiveGrant;
            await expect(callCompanion('status')).resolves.toBeDefined();
            reported = { ...grant, paused: true };
            await expect(callCompanion('status')).resolves.toBeDefined();
            reported = { ...grant, rules: { ...grant.rules, recipients: null } };
            await expect(callCompanion('status')).rejects.toThrow('changed outside');
            await callCompanion('revoke');
            await expect(callCompanion('status')).rejects.toThrow('Connect your agent');
        } finally {
            Object.assign(global, { chrome });
        }
    });

    test('the instructions pin the companion and this extension', () => {
        const text = agentInstructions('a'.repeat(32), hash);
        expect(text).toContain(`agent-companion-${hash.slice(0, 12)}.cjs`);
        expect(text).toContain(`SHA-256 is ${hash}`);
        expect(text).toContain(`--extension ${'a'.repeat(32)}`);
    });

    test('the fee is shown in euro at the rate of the chain', () => {
        // The rate of Mainnet and a real fee on 1 January 2027: 501 energy at 0.00002 euro.
        const rate = { numerator: BigInt('14411518807585587200'), denominator: BigInt('19323684993') };
        expect(inEuro(BigInt(7472872), rate)).toBe('about €0.01');
        expect(inEuro(BigInt(3000000), rate)).toBe('less than €0.01');
        expect(inEuro(BigInt(745795000), rate)).toBe('about €1.00');
        expect(inEuro(BigInt(74579500000000), rate)).toBe('about €99999.92');
    });

    test('amounts and recipients are parsed exactly', () => {
        expect(toUnits('0.000001', 6)).toBe('1');
        expect(toUnits('5', 0)).toBe('5');
        expect(() => toUnits('5.0', 0)).toThrow();
        expect(fromUnits('5', 0)).toBe('5');
        expect(fromUnits('1250000', 6)).toBe('1.25');
        expect(fromUnits('15', 1)).toBe('1.5');
        expect(parseRecipients(`${payer}, ${shop}\n`)).toEqual([payer, shop]);
        expect(() => parseRecipients(`${payer} nope`)).toThrow('nope');
        expect(() => parseRecipients(' ')).toThrow();
    });

    test('companion limits, reservations, restarts and separate processes', () => {
        const script = path.resolve(__dirname, '../agent-companion/live-verify.cjs');
        expect(execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 50000 })).toContain(
            'live policy ok'
        );
    }, 60000);
});
