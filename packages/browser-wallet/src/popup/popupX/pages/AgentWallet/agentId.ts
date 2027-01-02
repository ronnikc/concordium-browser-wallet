import { Buffer } from 'buffer';
import {
    AccountAddress,
    buildBasicAccountSigner,
    ConcordiumGRPCClient,
    ContractEvent,
    isUpdateContractSummary,
    signMessage,
    Transaction,
    TransactionEventTag,
    TransactionExpiry,
    TransactionHash,
    TransactionStatusEnum,
} from '@concordium/web-sdk';
import { exclusive, readOutcome } from './live';
import {
    Card,
    finalizedBinding,
    ownerFee,
    prepareBinding,
    prepareRegistration,
    Registry,
    registeredToken,
} from './registry';

/** One Agent ID on its way from a draft to a finished ID with a paying account. */
export type AgentId = {
    key: string;
    network: string;
    name: string;
    owner: string;
    /** The account that pays for this agent. The owner account, or a separate one that has to be linked. */
    payer: string;
    /** Whether the wallet still has to sign and publish a card before the mint. */
    unsigned?: boolean;
    card?: Card;
    token?: string;
    linked?: boolean;
    /** Recorded before the transaction is sent, so that closing the wallet can never cause a second one. */
    open?: { step: 'mint' | 'link'; hash: string; expiry: number };
};
export const isComplete = (id: AgentId) => Boolean(id.token && id.linked);

const storage = 'agentIdentityV1';
export const loadIds = async (network: string): Promise<AgentId[]> =>
    ((await chrome.storage.local.get(storage))[storage] ?? []).filter((id: AgentId) => id.network === network);
/** Replace or add one entry, or remove it when there is no replacement. */
const store = (key: string, next?: AgentId) =>
    navigator.locks.request('agentWalletIdentity', async () => {
        const all: AgentId[] = (await chrome.storage.local.get(storage))[storage] ?? [];
        const rest = all.filter((id) => id.key !== key);
        await chrome.storage.local.set({ [storage]: next ? [next, ...rest] : rest });
    });
export async function saveId(id: AgentId) {
    await store(id.key, id);
    return id;
}
export async function discard(id: AgentId) {
    if (id.token || id.open) throw new Error('This Agent ID is already on the chain.');
    await store(id.key);
}

const random = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('hex');
export function draft(input: Pick<AgentId, 'network' | 'name' | 'owner' | 'payer' | 'unsigned' | 'card'>): AgentId {
    const name = input.name.trim();
    if (!name || name.length > 60) throw new Error('Give the agent a name of up to 60 characters.');
    return { ...input, name, key: random(8), linked: input.owner === input.payer };
}

// The same public card host and the same format as Agent OS Protocol and Age of Jarls use for their Agent IDs.
const cardHost = 'https://lobby.agent-os-protocol.com';
export async function buildCard(id: AgentId, network: Registry['network'], signingKey: string) {
    const slug = id.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    const did = `did:ccd:${network}:${slug || 'agent'}-${id.key.slice(0, 8)}`;
    const owner = `did:ccd:${network}:${id.owner}`;
    const role = 'payments';
    const time = new Date().toISOString();
    const signatures = await signMessage(
        AccountAddress.fromBase58(id.owner),
        `Agent OS Agent Card\nDID: ${did}\nName: ${id.name}\nRole: ${role}\nOwner: ${owner}`,
        buildBasicAccountSigner(signingKey)
    );
    // Keys in alphabetical order, then the signature. The hash on the chain covers exactly these bytes.
    const text = JSON.stringify({
        allowedScopes: [],
        capabilities: [role],
        createdAt: time,
        description: 'AI agent that pays through the Concordium Agent Wallet, within limits set by its owner.',
        did,
        mediaType: 'application/a2a-agent-card+json',
        name: id.name,
        network,
        owner,
        ownerAddress: id.owner,
        ownerPolicy: 'self',
        runtime: 'concordium-agent-wallet',
        supportedProtocols: ['x402', 'mcp'],
        updatedAt: time,
        version: '1.0.0',
        signature: signatures[0][0],
        signedBy: id.owner,
    });
    return { did, text };
}
const sha256 = async (bytes: Uint8Array) => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');

/** Step 1. The owner signs the public card, and the wallet checks that the host serves exactly what was signed. */
export async function publishCard(id: AgentId, network: Registry['network'], signingKey: string) {
    const { did, text } = await buildCard(id, network, signingKey);
    const url = `${cardHost}/agent-cards/${encodeURIComponent(did)}`;
    const options = { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' } as const;
    const timeout = () => AbortSignal.timeout(20000);
    const served = await fetch(`${cardHost}/api/v1/agent-lobby/agent-cards`, {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: `{"did":${JSON.stringify(did)},"card":${text}}`,
        signal: timeout(),
    })
        .then((r) => (r.ok ? fetch(url, { ...options, signal: timeout() }) : undefined))
        .then((r) => (r?.ok ? r.text() : undefined))
        .catch(() => undefined);
    if (served !== text)
        throw new Error('The Agent Card could not be published. Try again, or choose "Without a card" instead.');
    return saveId({ ...id, unsigned: false, card: { url, hash: await sha256(new TextEncoder().encode(text)) } });
}

const reloaded = async (id: AgentId) => (await loadIds(id.network)).find((i) => i.key === id.key);
/** Sign and send one registry call. Only one can be open for an Agent ID, also with two wallet windows. */
const sendCall = (
    client: ConcordiumGRPCClient,
    registry: Registry,
    id: AgentId,
    step: 'mint' | 'link',
    signingKey: string,
    prepare: () => Promise<Transaction.Signable>
) =>
    exclusive(async () => {
        const current = await reloaded(id);
        if (!current || current.open || (step === 'mint' ? current.token : current.linked)) return current ?? id;
        const fee = await ownerFee(client, registry);
        const { accountAvailableBalance } = await client.getAccountInfo(AccountAddress.fromBase58(id.owner));
        if (fee && accountAvailableBalance.microCcdAmount < fee.microCcdAmount)
            throw new Error('The owner account does not hold enough CCD for the network fee.');
        const call = await prepare();
        const signed = await Transaction.signAndFinalize(call, buildBasicAccountSigner(signingKey));
        // The chain knows a transaction by the hash of the whole block item. Transaction.getAccountTransactionHash
        // leaves out the kind byte in SDK versions before 12.1.1, and that hash never appears on the chain.
        const hash = await sha256(Transaction.serializeBlockItem(signed));
        const open = { step, hash, expiry: TransactionExpiry.toDate(call.header.expiry).getTime() };
        const next = await saveId({ ...current, open });
        // The node may have it even though the answer was lost. From here only the chain decides.
        const answer = await client.sendTransaction(signed).catch(() => undefined);
        const known = answer?.toString();
        return known && known !== hash ? saveId({ ...next, open: { ...open, hash: known } }) : next;
    });

/** Step 2. The owner mints. On Mainnet Concordium pays the network fee. */
export const mint = (client: ConcordiumGRPCClient, registry: Registry, id: AgentId, ownerKey: string) =>
    sendCall(client, registry, id, 'mint', ownerKey, () =>
        prepareRegistration(client, registry, AccountAddress.fromBase58(id.owner), id.card)
    );
/** Step 3. The paying account agrees with its own signature, and the owner records it in the registry. */
export const link = (
    client: ConcordiumGRPCClient,
    registry: Registry,
    id: AgentId,
    ownerKey: string,
    payerKey: string
) =>
    sendCall(client, registry, id, 'link', ownerKey, () =>
        prepareBinding(
            client,
            registry,
            BigInt(id.token as string),
            AccountAddress.fromBase58(id.owner),
            AccountAddress.fromBase58(id.payer),
            (message) => buildBasicAccountSigner(payerKey).sign(message)
        )
    );

async function registryEvents(client: ConcordiumGRPCClient, registry: Registry, hash: string) {
    const status = await client.getBlockItemStatus(TransactionHash.fromHexString(hash));
    const summary = status.status === TransactionStatusEnum.Finalized ? status.outcome.summary : undefined;
    if (!summary || !isUpdateContractSummary(summary)) throw new Error('The result of the mint could not be read.');
    return summary.events.flatMap((e) =>
        e?.tag === TransactionEventTag.Updated &&
        e.address.index === registry.index &&
        e.address.subindex === registry.subindex
            ? e.events.map((event) => ContractEvent.toHexString(event).toLowerCase())
            : []
    );
}

/** Read whether the open transaction is final. A failed one can be tried again, because it changed nothing. */
export async function follow(client: ConcordiumGRPCClient, registry: Registry, id: AgentId) {
    if (!id.open) return id;
    const { step, hash } = id.open;
    const result = await readOutcome(client, { ...id.open, network: id.network });
    if (!result) return id;
    const { open, ...closed } = id;
    if (result.outcome !== 'finalized') {
        await saveId(closed);
        throw new Error(
            result.outcome === 'rejected'
                ? 'The Agent Registry refused the transaction. Nothing was changed. You can try again.'
                : 'The transaction expired before it reached a block. You can try again.'
        );
    }
    const owner = AccountAddress.fromBase58(id.owner);
    const token = step === 'mint' ? registeredToken(await registryEvents(client, registry, hash), owner) : undefined;
    // The registry itself has the last word, not the receipt.
    const record = await finalizedBinding(client, registry, token ?? BigInt(id.token as string), owner);
    const payer = step === 'mint' ? id.owner : id.payer;
    if (!record.owned || record.payer !== payer) throw new Error('The registry does not show the expected record yet.');
    return saveId({ ...closed, token: token?.toString() ?? id.token, linked: id.payer === payer });
}

/** Use an Agent ID that was minted elsewhere, for example in Agent OS Protocol. An account of this wallet must own it. */
export async function adopt(client: ConcordiumGRPCClient, registry: Registry, text: string, accounts: string[]) {
    const token = text.trim().replace(/^#/, '');
    if (!/^\d{1,19}$/.test(token)) throw new Error('Enter the number of the Agent ID, for example 6282.');
    const known = (await loadIds(registry.genesis)).find((id) => id.token === String(BigInt(token)));
    const records = await Promise.all(
        accounts.map(async (owner) => ({
            owner,
            ...(await finalizedBinding(client, registry, BigInt(token), AccountAddress.fromBase58(owner))),
        }))
    ).catch(() => {
        throw new Error('This Agent ID could not be read from the registry.');
    });
    const mine = records.find((r) => r.owned);
    if (!mine) throw new Error('No account in this wallet owns this Agent ID.');
    const here = accounts.find((a) => a === mine.payer);
    return saveId({
        ...(known ??
            draft({ network: registry.genesis, name: `Agent ${token}`, owner: mine.owner, payer: mine.owner })),
        owner: mine.owner,
        payer: here ?? accounts.find((a) => a !== mine.owner) ?? mine.owner,
        token: String(BigInt(token)),
        linked: Boolean(here),
    });
}
