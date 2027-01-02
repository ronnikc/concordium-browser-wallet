import { Buffer } from 'buffer';
import { createHash, webcrypto } from 'crypto';
import {
    AccountAddress,
    AccountInfo,
    CcdAmount,
    ConcordiumGRPCClient,
    ContractAddress,
    ContractEvent,
    ReturnValue,
    SequenceNumber,
    Transaction,
    TransactionHash,
    verifyMessageSignature,
} from '@concordium/web-sdk';
import {
    checkSponsorship,
    mintRequest,
    officialRegistry,
    payerMessage,
    registeredToken,
    testnetRegistry,
    tokenHex,
} from '@popup/popupX/pages/AgentWallet/registry';
import {
    adopt,
    AgentId,
    discard,
    draft,
    follow,
    isComplete,
    link,
    loadIds,
    mint,
    publishCard,
    saveId,
} from '@popup/popupX/pages/AgentWallet/agentId';

// The Node types of this project know webcrypto only by name.
const { subtle } = webcrypto as unknown as Crypto;
const ed = { name: 'Ed25519' };
const secret = { owner: '11'.repeat(32), payer: '22'.repeat(32), sponsor: '33'.repeat(32) };
const owner = '4QvZXeKbWf1GYVSBuKnpPmFnfU9VB8eYQgSEPFh1JpFQc7kaih';
const payer = '3S9daBAbLBN3UtvXQHcurkvBbNdFfDJteAKk8ZghUVENBtPfBg';
const sponsor = officialRegistry.sponsor as string;
// What contract_info of the registry reports for both networks. Do not take it from the profiles that are tested here.
const liveModule = '0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb';
const block = 'cd'.repeat(32);
const bytesOf = (a: string) => Buffer.from(AccountAddress.toBuffer(AccountAddress.fromBase58(a))).toString('hex');

async function account(address: string, key: string): Promise<AccountInfo> {
    const pkcs8 = Buffer.from(`302e020100300506032b657004220420${key}`, 'hex');
    const { x } = await subtle.exportKey('jwk', await subtle.importKey('pkcs8', pkcs8, ed, true, ['sign']));
    const verifyKey = Buffer.from(x as string, 'base64').toString('hex');
    return {
        accountAddress: AccountAddress.fromBase58(address),
        accountAvailableBalance: CcdAmount.fromCcd(1000),
        accountThreshold: 1,
        accountCredentials: {
            0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey } } } } } },
        },
    } as unknown as AccountInfo;
}

const answer = (text: string) => ({
    ok: true,
    text: async () => text,
    body: {
        getReader: () => {
            const parts = [new TextEncoder().encode(text)];
            return { read: async () => ({ done: !parts.length, value: parts.shift() }), cancel: async () => undefined };
        },
    },
});
/** How a node computes it: over the whole block item, including the byte that tells the kind. */
const chainHash = (tx: Transaction.Finalized) =>
    createHash('sha256').update(Transaction.serializeBlockItem(tx)).digest('hex');

/** A registry with one token at most, which answers like the live contract. */
function chain(registry = officialRegistry) {
    const state = {
        module: liveModule,
        token: BigInt(6283),
        owner: '',
        payer: '',
        sent: [] as Transaction.Finalized[],
        outcome: 'finalized' as 'finalized' | 'rejected' | 'open' | 'absent',
        lose: false,
        clock: Date.now(),
        posted: [] as string[],
        trials: 0,
    };
    const infos: Record<string, Promise<AccountInfo>> = {
        [owner]: account(owner, secret.owner),
        [payer]: account(payer, secret.payer),
        [sponsor]: account(sponsor, secret.sponsor),
    };
    const time = '00'.repeat(8);
    const client = {
        getConsensusStatus: async () => ({ genesisBlock: registry.genesis, lastFinalizedBlock: block }),
        getBlockInfo: async () => ({ blockSlotTime: new Date(state.clock) }),
        getInstanceInfo: async () => ({ sourceModule: state.module }),
        getNextAccountNonce: async () => ({ nonce: SequenceNumber.create(BigInt(4)), allFinal: true }),
        getAccountInfo: async (a: AccountAddress.Type) => infos[a.address],
        getBlockChainParameters: async () => ({
            euroPerEnergy: { numerator: BigInt(1), denominator: BigInt(50000) },
            microGTUPerEuro: { numerator: BigInt(200000000), denominator: BigInt(1) },
        }),
        invokeContract: async ({
            method,
            parameter,
        }: {
            method: { toString(): string };
            parameter: { buffer: Uint8Array };
        }) => {
            const answers: Record<string, string> = {
                balanceOf: `01000${
                    Buffer.from(parameter.buffer)
                        .toString('hex')
                        .endsWith(bytesOf(state.owner || payer)) && state.owner
                        ? 1
                        : 0
                }`,
                getAgentWallet: state.payer ? `01${bytesOf(state.payer)}` : '00',
                getAgentWalletNonce: '010000000000000000',
            };
            const name = method.toString().split('.')[1];
            if (!answers[name]) state.trials += 1;
            return { tag: 'success', returnValue: ReturnValue.fromHexString(answers[name] ?? '') };
        },
        sendTransaction: async (tx: Transaction.Finalized) => {
            state.sent.push(tx);
            if (state.lose) throw new Error('connection lost');
        },
        getBlockItemStatus: async () => {
            if (state.outcome === 'absent') throw Object.assign(new Error('nf'), { code: 'NOT_FOUND' });
            if (state.outcome === 'open') return { status: 'received' };
            const id = `08${tokenHex(state.token)}`;
            const who = bytesOf(owner);
            const events = [`fe${id}0100${who}`, `f0${id}${who}000000${time}`, `f5${id}01${who}${time}`];
            const success = {
                transactionType: 'update',
                events: [
                    {
                        tag: 'Updated',
                        address: ContractAddress.create(registry.index, registry.subindex),
                        events: events.map(ContractEvent.fromHexString),
                    },
                ],
            };
            const failure = {
                transactionType: 'failed',
                failedTransactionType: 'update',
                rejectReason: { tag: 'OutOfEnergy' },
            };
            return {
                status: 'finalized',
                outcome: {
                    blockHash: block,
                    summary: { type: 'accountTransaction', ...(state.outcome === 'rejected' ? failure : success) },
                },
            };
        },
    } as unknown as ConcordiumGRPCClient;
    /** The sponsor service signs whatever it is asked to, optionally after somebody changed the request. */
    const service = (change = (x: string) => x) =>
        jest.fn(async (_: string, { body }: { body: string }) => {
            state.posted.push(body);
            const ask = JSON.parse(change(body));
            const call = ask.payload.payload;
            const unsigned = Transaction.builderFromJSON({
                version: 1,
                header: { executionEnergyAmount: ask.payload.header.executionEnergyAmount },
                payload: { ...call, amount: String(call.amount) },
            } as never) as ReturnType<typeof Transaction.updateContract>;
            const {
                AccountAddress: A,
                TransactionExpiry,
                buildBasicAccountSigner,
            } = await import('@concordium/web-sdk');
            const signed = await Transaction.sponsor(
                unsigned
                    .addMetadata({
                        sender: A.fromBase58(ask.sender),
                        nonce: SequenceNumber.create(BigInt(ask.nonce)),
                        expiry: TransactionExpiry.fromDate(new Date(Date.now() + 300000)),
                    })
                    .addSponsor(A.fromBase58(sponsor))
                    .build() as never,
                buildBasicAccountSigner(secret.sponsor)
            );
            return answer(Transaction.toJSONString(signed));
        });
    return { state, client, service };
}
const start = (extra: Partial<AgentId> = {}, genesis = officialRegistry.genesis) =>
    saveId({ ...draft({ network: genesis, name: ' My agent ', owner, payer }), ...extra });

describe('live Agent ID', () => {
    let disk: Record<string, unknown>;
    beforeAll(() => {
        Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
        Object.defineProperty(globalThis.navigator, 'locks', {
            value: { request: async (_: string, task: () => unknown) => task() },
            configurable: true,
        });
        Object.assign(AbortSignal, { timeout: () => undefined });
    });
    beforeEach(() => {
        disk = {};
        Object.assign(globalThis, {
            chrome: {
                storage: {
                    local: {
                        get: async (k: string) => JSON.parse(JSON.stringify(k in disk ? { [k]: disk[k] } : {})),
                        set: async (v: Record<string, unknown>) => Object.assign(disk, JSON.parse(JSON.stringify(v))),
                    },
                },
            },
        });
    });

    test('reads the token from real Mainnet and Testnet registrations', () => {
        const mainnet = [
            'fe088a1800000000000001008927d973c7ccea5c7221cbe03b7cd3e61de6351495e5c9811382ab918770e11c',
            'f0088a180000000000008927d973c7ccea5c7221cbe03b7cd3e61de6351495e5c9811382ab918770e11c012200000068747470733a2f2f6578616d706c652e636f6d2f706f632d6167656e742e6a736f6e0144136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a00f57251baa2010000',
            'f5088a18000000000000018927d973c7ccea5c7221cbe03b7cd3e61de6351495e5c9811382ab918770e11cf57251baa2010000',
        ];
        expect(registeredToken(mainnet, AccountAddress.fromBase58(sponsor))).toBe(BigInt(6282));
        expect(() => registeredToken(mainnet, AccountAddress.fromBase58(owner))).toThrow();
        const testnet = [
            'fe084d09000000000000010094c7938c98198f4ec7f4f7392f6040bf2f6de16908a1bd086316f4551eb94cbb',
            'f0084d0900000000000094c7938c98198f4ec7f4f7392f6040bf2f6de16908a1bd086316f4551eb94cbb0000009ebaa3bba2010000',
            'f5084d090000000000000194c7938c98198f4ec7f4f7392f6040bf2f6de16908a1bd086316f4551eb94cbb9ebaa3bba2010000',
        ];
        const who = AccountAddress.fromBase58('45GYzCjNUQurQEN8TRmWDjdYhfKJgrusZ6jUGs373NamwjmRh6');
        expect(registeredToken(testnet, who)).toBe(BigInt(2381));
        expect(tokenHex(BigInt(2381))).toBe('4d09000000000000');
    });

    test('the payer signs exactly the message that the registry service of Concordium builds', () => {
        const binding = { payer: AccountAddress.fromBase58(owner), nonce: BigInt(0), deadline: BigInt(1798712345000) };
        const tail = 'c168d0b341af157042aee4a5299da8e96e78dbe6d48e018b8b11352a3d090d6d0000000000000000a8419ccba2010000';
        const domain = '4349532d383030342f76312f7365744167656e7457616c6c6574';
        const mainnet = payerMessage({
            ...binding,
            registry: officialRegistry,
            token: BigInt(6282),
            owner: AccountAddress.fromBase58(sponsor),
        });
        expect(mainnet.toString('hex')).toBe(
            `${domain}8a180000000000008927d973c7ccea5c7221cbe03b7cd3e61de6351495e5c9811382ab918770e11c${tail}62270000000000000000000000000000${officialRegistry.genesis}`
        );
        const testnet = payerMessage({
            ...binding,
            registry: testnetRegistry,
            token: BigInt(2381),
            owner: AccountAddress.fromBase58('45GYzCjNUQurQEN8TRmWDjdYhfKJgrusZ6jUGs373NamwjmRh6'),
        });
        expect(testnet.toString('hex')).toBe(
            `${domain}4d0900000000000094c7938c98198f4ec7f4f7392f6040bf2f6de16908a1bd086316f4551eb94cbb${tail}02320000000000000000000000000000${testnetRegistry.genesis}`
        );
    });

    test('accepts the real answer of the sponsor service only for the exact request', async () => {
        const real = {
            version: 1,
            signatures: {
                sender: {},
                sponsor: {
                    0: {
                        0: '80497b19ab0bfd09f77a09700d0c23604f786480f4329d7091cc62a4f0df64e53e14c4b9774314a22a59cfb9b39df976fab0b201a86625b44868d760f6ac1e03',
                    },
                },
            },
            header: {
                sender: owner,
                nonce: 1,
                expiry: 1798709445,
                executionEnergyAmount: 30000,
                numSignatures: 1,
                sponsor: { account: sponsor, numSignatures: 1 },
            },
            payload: {
                type: 'update',
                amount: '0',
                address: { index: 10082, subindex: 0 },
                receiveName: 'CIS-8004.register',
                message: '00000000000000',
            },
        };
        const at = new Date(1798709445000 - 200000);
        const info = await account(sponsor, secret.sponsor);
        const expected = mintRequest(officialRegistry, AccountAddress.fromBase58(owner), 1);
        // The public key of the real sponsor is not in this test, so the signature itself does not verify here.
        await expect(checkSponsorship(expected, real, info, at)).rejects.toThrow();
        const verify = jest.spyOn(Transaction, 'verifySignature').mockResolvedValue(true);
        try {
            const tx = await checkSponsorship(expected, real, info, at);
            expect(tx.header.sender.address).toBe(owner);
            const changed = [
                { ...real, payload: { ...real.payload, amount: '1' } },
                { ...real, payload: { ...real.payload, receiveName: 'CIS-8004.transfer' } },
                { ...real, payload: { ...real.payload, address: { index: 10083, subindex: 0 } } },
                { ...real, header: { ...real.header, nonce: 2 } },
                { ...real, header: { ...real.header, sponsor: { account: payer, numSignatures: 1 } } },
            ];
            await Promise.all(changed.map((c) => expect(checkSponsorship(expected, c, info, at)).rejects.toThrow()));
            await expect(checkSponsorship(expected, real, info, new Date(1798709446000))).rejects.toThrow();
        } finally {
            verify.mockRestore();
        }
    });

    test('Mainnet: sponsored mint and sponsored payer link, each sent once', async () => {
        const { state, client, service } = chain();
        const fetched = service();
        Object.assign(globalThis, { fetch: fetched });
        let id = await start();
        expect(id.name).toBe('My agent');
        id = await mint(client, officialRegistry, id, secret.owner);
        expect(state.sent).toHaveLength(1);
        const [tx] = state.sent;
        expect(tx.header).toHaveProperty('sponsor.address', sponsor);
        expect(tx.header.sender.address).toBe(owner);
        expect(id.open).toMatchObject({
            step: 'mint',
            hash: chainHash(tx),
        });
        // A second click, or a second window with an old copy, does not mint again.
        await mint(client, officialRegistry, { ...id, open: undefined }, secret.owner);
        expect(state.sent).toHaveLength(1);
        state.outcome = 'open';
        expect((await follow(client, officialRegistry, id)).open).toBeDefined();
        state.outcome = 'finalized';
        Object.assign(state, { owner, payer: owner });
        id = await follow(client, officialRegistry, id);
        expect(id).toMatchObject({ token: '6283', linked: false });
        expect(id.open).toBeUndefined();
        expect(isComplete(id)).toBe(false);

        id = await link(client, officialRegistry, id, secret.owner, secret.payer);
        expect(state.sent).toHaveLength(2);
        const ask = JSON.parse(state.posted[1]);
        expect(ask.payload.payload.receiveName).toBe('CIS-8004.setAgentWallet');
        expect(ask.payload.payload.message.slice(0, 82)).toBe(`08${tokenHex(BigInt(6283))}${bytesOf(payer)}`);
        // The registry decides, not the receipt.
        await expect(follow(client, officialRegistry, id)).rejects.toThrow('does not show the expected record');
        state.payer = payer;
        id = await follow(client, officialRegistry, id);
        expect(isComplete(id)).toBe(true);
        expect(await loadIds(officialRegistry.genesis)).toEqual([id]);
        expect(await loadIds(testnetRegistry.genesis)).toEqual([]);
        await expect(discard(id)).rejects.toThrow();
    });

    test('Mainnet: never falls back to a mint that the owner pays', async () => {
        const { state, client, service } = chain();
        const id = await start();
        Object.assign(globalThis, { fetch: jest.fn(async () => ({ ok: false })) });
        await expect(mint(client, officialRegistry, id, secret.owner)).rejects.toThrow('sponsor service');
        Object.assign(globalThis, { fetch: service((x) => x.replace('"amount":0', '"amount":5000000')) });
        await expect(mint(client, officialRegistry, id, secret.owner)).rejects.toThrow();
        state.module = '00'.repeat(32);
        Object.assign(globalThis, { fetch: service() });
        await expect(mint(client, officialRegistry, id, secret.owner)).rejects.toThrow('Registry was changed');
        expect(state.sent).toHaveLength(0);
        expect((await loadIds(id.network))[0].open).toBeUndefined();
    });

    test('follows the hash that the node returns', async () => {
        const { client, service } = chain();
        Object.assign(globalThis, { fetch: service() });
        Object.assign(client, { sendTransaction: async () => TransactionHash.fromHexString('ee'.repeat(32)) });
        const id = await mint(client, officialRegistry, await start(), secret.owner);
        expect(id.open?.hash).toBe('ee'.repeat(32));
        expect(await loadIds(id.network)).toEqual([id]);
    });

    test('a lost answer is followed on the chain, and a failed mint can be tried again', async () => {
        const { state, client, service } = chain();
        Object.assign(globalThis, { fetch: service() });
        state.lose = true;
        let id = await mint(client, officialRegistry, await start(), secret.owner);
        expect(id.open).toBeDefined();
        state.outcome = 'absent';
        expect((await follow(client, officialRegistry, id)).open).toBeDefined();
        state.clock = Date.now() + 3600000;
        await expect(follow(client, officialRegistry, id)).rejects.toThrow('expired');
        [id] = await loadIds(id.network);
        expect(id.open).toBeUndefined();
        id = await mint(client, officialRegistry, id, secret.owner);
        state.outcome = 'rejected';
        await expect(follow(client, officialRegistry, id)).rejects.toThrow('refused');
        [id] = await loadIds(id.network);
        expect(id).toMatchObject({ name: 'My agent' });
        expect(id.token).toBeUndefined();
        await discard(id);
        expect(await loadIds(id.network)).toEqual([]);
    });

    test('Testnet: the owner pays after a trial run, up to a fixed amount', async () => {
        const { state, client } = chain(testnetRegistry);
        const none = jest.fn();
        Object.assign(globalThis, { fetch: none });
        const id = await mint(
            client,
            testnetRegistry,
            await start({ payer: owner, linked: true }, testnetRegistry.genesis),
            secret.owner
        );
        expect(none).not.toHaveBeenCalled();
        expect(state.trials).toBe(1);
        expect(state.sent[0].header).not.toHaveProperty('sponsor');
        expect(state.sent[0].payload).toMatchObject({ receiveName: { value: 'CIS-8004.register' } });
        Object.assign(state, { owner, payer: owner });
        // The owner account pays, so there is nothing left to link.
        expect(isComplete(await follow(client, testnetRegistry, id))).toBe(true);
    });

    test('the published card is signed by the owner and pinned by its exact hash', async () => {
        const cards: Record<string, string> = {};
        let tamper = false;
        const host = jest.fn(async (url: string, init: { body?: string }) => {
            if (!init.body) return { ok: true, text: async () => cards[url] + (tamper ? ' ' : '') };
            const { did, card } = JSON.parse(init.body);
            cards[`https://lobby.agent-os-protocol.com/agent-cards/${encodeURIComponent(did)}`] = JSON.stringify(card);
            return { ok: true };
        });
        Object.assign(globalThis, { fetch: host });
        const id = await start({ unsigned: true });
        const { card, unsigned } = await publishCard(id, 'mainnet', secret.owner);
        expect(unsigned).toBe(false);
        const [[url, text]] = Object.entries(cards);
        expect(card).toEqual({
            url,
            hash: Buffer.from(await subtle.digest('SHA-256', Buffer.from(text))).toString('hex'),
        });
        const json = JSON.parse(text);
        expect(json).toMatchObject({ name: 'My agent', network: 'mainnet', ownerAddress: owner, signedBy: owner });
        expect(json.did).toMatch(/^did:ccd:mainnet:my-agent-[0-9a-f]{8}$/);
        const message = `Agent OS Agent Card\nDID: ${json.did}\nName: My agent\nRole: payments\nOwner: did:ccd:mainnet:${owner}`;
        const signature = { 0: { 0: json.signature } };
        expect(await verifyMessageSignature(message, signature, await account(owner, secret.owner))).toBe(true);
        expect(await verifyMessageSignature(`${message}x`, signature, await account(owner, secret.owner))).toBe(false);
        expect(Object.keys(json).sort()).toEqual(
            [
                ...['allowedScopes', 'capabilities', 'createdAt', 'description', 'did', 'mediaType', 'name', 'network'],
                ...['owner', 'ownerAddress', 'ownerPolicy', 'runtime', 'signature', 'signedBy', 'supportedProtocols'],
                ...['updatedAt', 'version'],
            ].sort()
        );
        tamper = true;
        await expect(publishCard(id, 'mainnet', secret.owner)).rejects.toThrow('could not be published');
    });

    test('an Agent ID from another app can be used only by its owner', async () => {
        const { state, client } = chain();
        await expect(adopt(client, officialRegistry, '6283', [owner, payer])).rejects.toThrow('No account');
        await expect(adopt(client, officialRegistry, 'abc', [owner])).rejects.toThrow('number');
        Object.assign(state, { owner, payer: owner });
        const id = await adopt(client, officialRegistry, '#6283', [payer, owner]);
        expect(id).toMatchObject({ token: '6283', owner, payer: owner, linked: true });
        state.payer = sponsor;
        const again = await adopt(client, officialRegistry, '6283', [payer, owner]);
        expect(again).toMatchObject({ key: id.key, payer, linked: false });
        expect(await loadIds(officialRegistry.genesis)).toHaveLength(1);
    });
});
