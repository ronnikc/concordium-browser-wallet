import React, { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { AccountAddress, ConcordiumGRPCClient } from '@concordium/web-sdk';
import { useAsyncMemo } from 'wallet-common-helpers';
import { grpcClientAtom } from '@popup/store/settings';
import { usePrivateKey } from '@popup/shared/utils/account-helpers';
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
} from './agentId';
import { fromUnits, short } from './model';
import { Row } from './parts';
import { ownerFee, publicCard, Registry, tokenHex } from './registry';

const FOLLOW_INTERVAL = 3000;
const messageOf = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Unable to complete this step.');
export const explorerLink = ({ network, index, subindex }: Registry, token: string) =>
    `https://ccdexplorer.io/${network}/token/${index}/${subindex}/${tokenHex(BigInt(token))}`;

type Account = { address: string; name: string };
type Props = {
    accounts: Account[];
    /** The account that the connected agent already pays from. */
    payer?: string;
    registry: Registry;
    ids: AgentId[];
    change: (ids: AgentId[]) => void;
    /** The ID that the connected agent uses. It is shown first. */
    current?: string;
    /** The owner looks at another finished Agent ID. */
    select: (id: AgentId) => void;
    /** What the owner does next with a finished Agent ID. */
    next: (id: AgentId) => { text: string; go: () => Promise<void> | void } | undefined;
    skip?: () => void;
    /** Open the page of the wallet that creates an account. */
    create: () => void;
};

/** What each account can spend, in microCCD. */
function useHoldings(client: ConcordiumGRPCClient, accounts: string[]) {
    const [held, setHeld] = useState<Record<string, bigint>>({});
    useEffect(() => {
        let stopped = false;
        accounts.forEach((address) =>
            client.getAccountInfo(AccountAddress.fromBase58(address)).then(
                ({ accountAvailableBalance: { microCcdAmount } }) =>
                    !stopped && setHeld((all) => ({ ...all, [address]: microCcdAmount })),
                () => undefined
            )
        );
        return () => {
            stopped = true;
        };
    }, [client, accounts.join()]);
    return held;
}
type CardChoice = 'sign' | 'own' | 'none';

export default function Identity(props: Props) {
    const { accounts, payer: paying, registry, ids, change, current, select, next, skip, create } = props;
    const client = useAtomValue(grpcClientAtom);
    const [shown, show] = useState<string | undefined>(
        () => (ids.find((id) => !isComplete(id)) ?? ids.find((id) => id.token && id.token === current) ?? ids[0])?.key
    );
    const [form, setForm] = useState<'new' | 'existing' | undefined>(ids.length ? undefined : 'new');
    const [name, setName] = useState('');
    // The first account is the main one, and the newest is most likely the one that was made for the agent. Do not
    // depend on the account that is open: after creating one for the agent, that is often the new one.
    const other = (address?: string) => accounts.find((a) => a.address !== address)?.address ?? accounts[0].address;
    const [owner, setOwner] = useState(other(paying));
    const [payer, setPayer] = useState(paying ?? accounts[accounts.length - 1].address);
    const held = useHoldings(client, form === 'new' ? [owner, payer] : []);
    const mixedUp = owner !== payer && (held[payer] ?? BigInt(0)) > (held[owner] ?? held[payer]);
    const [choice, setChoice] = useState<CardChoice>('sign');
    const [url, setUrl] = useState('');
    const [digest, setDigest] = useState('');
    const [token, setToken] = useState('');
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const gate = useRef(false);
    const id = form ? undefined : ids.find((i) => i.key === shown) ?? ids[0];
    const ownerKey = usePrivateKey(id?.owner);
    const payerKey = usePrivateKey(id?.payer);
    const fee = useAsyncMemo(
        () => ownerFee(client, registry),
        () => undefined,
        [client, registry]
    );
    const label = (address: string) => {
        const found = accounts.find((a) => a.address === address);
        return found?.name ? `${found.name} · ${short(address)}` : short(address);
    };
    let cost = 'Sponsored · 0 CCD';
    if (!registry.sponsor)
        cost = fee ? `Up to ${fromUnits(fee.microCcdAmount.toString(), 6)} test CCD` : 'Calculating…';

    async function refresh(key?: string) {
        change(await loadIds(registry.genesis));
        if (key) show(key);
    }
    async function run(text: string, task: () => Promise<void>) {
        if (gate.current) return;
        gate.current = true;
        setBusy(text);
        setError('');
        try {
            await task();
        } catch (e) {
            setError(messageOf(e));
        } finally {
            gate.current = false;
            setBusy('');
        }
    }
    useEffect(() => setError(''), [form, name, owner, payer, choice, url, digest, token]);

    // Follow a sent transaction, also after the wallet was closed and opened again.
    const open = id?.open?.hash;
    useEffect(() => {
        if (!open || !id) return undefined;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        async function look() {
            try {
                await follow(client, registry, id as AgentId);
            } catch (e) {
                if (!stopped) setError(messageOf(e));
            }
            const all = await loadIds(registry.genesis);
            if (stopped) return;
            if (all.find((i) => i.key === id?.key)?.open?.hash === open) timer = setTimeout(look, FOLLOW_INTERVAL);
            else change(all);
        }
        look();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [open, client]);

    function button(text: string, task: () => Promise<void>, primary = false, disabled = false, working = 'Working…') {
        return (
            <button
                type="button"
                className={primary ? 'aw-primary' : ''}
                disabled={Boolean(busy) || disabled}
                onClick={() => run(working, task)}
            >
                {primary && busy ? busy : text}
            </button>
        );
    }
    const accountSelect = (title: string, hint: string, value: string, set: (v: string) => void, ownerToo = false) => (
        <label>
            {title}
            <select value={value} onChange={(e) => set(e.target.value)}>
                {accounts.map((a) => (
                    <option value={a.address} key={a.address}>
                        {label(a.address)}
                        {ownerToo && a.address === owner ? ' (owner)' : ''}
                    </option>
                ))}
            </select>
            <small>
                {hint}
                {held[value] !== undefined && ` Holds ${fromUnits(held[value].toString(), 6)} CCD.`}
            </small>
        </label>
    );
    const alert = error && <p role="alert">{error}</p>;

    if (form === 'existing')
        return (
            <>
                <p>
                    Did you already mint an Agent ID in Agent OS Protocol, Age of Jarls or the Concordium registry? Use
                    it here if an account in this wallet owns it.
                </p>
                <label>
                    Agent ID number
                    <input inputMode="numeric" value={token} onChange={(e) => setToken(e.target.value)} />
                </label>
                {alert}
                {button(
                    'Find Agent ID',
                    async () => {
                        const found = await adopt(
                            client,
                            registry,
                            token,
                            accounts.map((a) => a.address)
                        );
                        setForm(undefined);
                        await refresh(found.key);
                    },
                    true,
                    !token,
                    'Reading the registry…'
                )}
                <button type="button" onClick={() => setForm(ids.length ? undefined : 'new')}>
                    Back
                </button>
            </>
        );
    if (form === 'new' || !id)
        return (
            <>
                <section className="aw-hero">
                    <h3>Give your agent an ID</h3>
                    <p>It shows in the Concordium Agent Registry who stands behind this agent. You own it.</p>
                </section>
                <label>
                    Agent name
                    <input
                        value={name}
                        maxLength={60}
                        placeholder="My shopping agent"
                        onChange={(e) => setName(e.target.value)}
                    />
                </label>
                {accountSelect('Your main account', 'It owns the ID. The agent cannot use it.', owner, (address) => {
                    setOwner(address);
                    if (address === payer) setPayer(other(address));
                })}
                {accountSelect(
                    'The agent’s own account',
                    'The agent pays from it. Keep only what it may spend there.',
                    payer,
                    setPayer,
                    true
                )}
                {mixedUp && (
                    <>
                        <p role="alert">The agent’s account holds more than your main account. Are the two mixed up?</p>
                        <button
                            type="button"
                            onClick={() => {
                                setOwner(payer);
                                setPayer(owner);
                            }}
                        >
                            Swap the two accounts
                        </button>
                    </>
                )}
                {owner === payer && accounts.length > 1 && (
                    <p role="alert">
                        The agent would then pay from your main account. Choose another account for it, and keep there
                        only what it may spend.
                    </p>
                )}
                {accounts.length < 2 && (
                    <>
                        <small>Your agent should pay from an account of its own, with only what it may spend.</small>
                        <button type="button" onClick={create}>
                            Create an account for the agent
                        </button>
                    </>
                )}
                <label>
                    Agent Card
                    <select value={choice} onChange={(e) => setChoice(e.target.value as CardChoice)}>
                        <option value="sign">Sign and publish a card for me</option>
                        <option value="own">Use my own public card</option>
                        <option value="none">Without a card</option>
                    </select>
                </label>
                {choice === 'own' && (
                    <>
                        <label>
                            Card URL
                            <input value={url} placeholder="https://" onChange={(e) => setUrl(e.target.value)} />
                        </label>
                        <label>
                            Card SHA-256, optional
                            <input value={digest} onChange={(e) => setDigest(e.target.value)} />
                        </label>
                    </>
                )}
                <section>
                    <Row title="Network fee">{cost}</Row>
                    <small>
                        Public: the agent name and both account addresses. Your limits and payments are not published.
                        An Agent ID cannot be deleted.
                        {choice === 'sign' && ' Agent OS Protocol hosts the card, and the registry stores its hash.'}
                    </small>
                </section>
                {alert}
                {button(
                    'Continue',
                    async () => {
                        const hash = digest.trim().toLowerCase();
                        if (choice === 'own' && hash && !/^[0-9a-f]{64}$/.test(hash))
                            throw new Error('A SHA-256 has 64 characters, 0 to 9 and a to f.');
                        const made = await saveId(
                            draft({
                                network: registry.genesis,
                                name,
                                owner,
                                payer,
                                unsigned: choice === 'sign' || undefined,
                                card: choice === 'own' ? { url: publicCard(url), hash: hash || undefined } : undefined,
                            })
                        );
                        setName('');
                        setForm(undefined);
                        await refresh(made.key);
                    },
                    true
                )}
                <button type="button" onClick={() => setForm('existing')}>
                    I already have an Agent ID
                </button>
                {ids.length > 0 && (
                    <button type="button" onClick={() => setForm(undefined)}>
                        Back
                    </button>
                )}
                {skip && (
                    <button type="button" onClick={skip}>
                        Skip for now
                    </button>
                )}
            </>
        );

    const steps = [
        ...(id.unsigned !== undefined ? [{ title: 'Sign the Agent Card', done: !id.unsigned }] : []),
        { title: 'Mint the Agent ID', done: Boolean(id.token) },
        ...(id.owner === id.payer ? [] : [{ title: 'Let the account pay for this agent', done: Boolean(id.linked) }]),
    ];
    const at = steps.findIndex((s) => !s.done);
    const heading = `Step ${at + 1} of ${steps.length}: ${steps[at]?.title}`;
    const then = isComplete(id) ? next(id) : undefined;
    function action() {
        if (!id) return null;
        if (id.open)
            return (
                <>
                    <p role="status">Sent. Waiting for the chain to confirm it…</p>
                    <small>This takes about half a minute. You can close the wallet and come back.</small>
                    <code>{id.open.hash}</code>
                </>
            );
        if (id.unsigned)
            return button(
                heading,
                async () => {
                    if (!ownerKey) throw new Error('The owner account is not ready. Try again in a moment.');
                    await publishCard(id, registry.network, ownerKey);
                    await refresh();
                },
                true,
                !ownerKey,
                'Signing and publishing…'
            );
        if (!id.token)
            return button(
                heading,
                async () => {
                    if (!ownerKey) throw new Error('The owner account is not ready. Try again in a moment.');
                    await mint(client, registry, id, ownerKey);
                    await refresh();
                },
                true,
                !ownerKey,
                registry.sponsor ? 'Asking the sponsor…' : 'Minting…'
            );
        if (!id.linked)
            return button(
                heading,
                async () => {
                    if (!ownerKey || !payerKey) throw new Error('The accounts are not ready. Try again in a moment.');
                    await link(client, registry, id, ownerKey, payerKey);
                    await refresh();
                },
                true,
                !ownerKey || !payerKey,
                registry.sponsor ? 'Asking the sponsor…' : 'Linking…'
            );
        return then ? button(then.text, async () => then.go(), true) : null;
    }
    return (
        <>
            <section className="aw-hero">
                <small>{id.token ? 'CONCORDIUM AGENT REGISTRY' : 'NEW AGENT ID'}</small>
                <h3>{id.token ? `Agent ID #${id.token}` : id.name}</h3>
                {id.token && <p>{id.name}</p>}
            </section>
            {ids.length > 1 && (
                <label>
                    Agent
                    <select
                        value={id.key}
                        onChange={(e) => {
                            show(e.target.value);
                            const picked = ids.find((i) => i.key === e.target.value);
                            if (picked && isComplete(picked)) select(picked);
                        }}
                    >
                        {ids.map((i) => (
                            <option value={i.key} key={i.key}>
                                {i.token ? `#${i.token} · ${i.name}` : `${i.name} (not finished)`}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            <section>
                {steps.map((s, i) => (
                    <Row title={`${i + 1}. ${s.title}`} key={s.title}>
                        {(s.done && 'Done') || (i === at && id.open ? 'Sent' : 'Open')}
                    </Row>
                ))}
            </section>
            <section>
                <Row title="Network">{registry.network === 'mainnet' ? 'Mainnet' : 'Testnet'}</Row>
                <Row title="Owner">{label(id.owner)}</Row>
                <Row title={id.linked ? 'Pays from' : 'Will pay from'}>{label(id.payer)}</Row>
                {!isComplete(id) && <Row title="Network fee">{cost}</Row>}
                {id.card && (
                    <a href={id.card.url} target="_blank" rel="noopener noreferrer">
                        Public Agent Card ↗
                    </a>
                )}
                {id.token && (
                    <a href={explorerLink(registry, id.token)} target="_blank" rel="noopener noreferrer">
                        View on the chain explorer ↗
                    </a>
                )}
            </section>
            {alert}
            {action()}
            {isComplete(id) && id.token === current && <small>Your connected agent uses this ID.</small>}
            {!isComplete(id) && !id.open && id.token && (
                <small>The ID exists. This last step tells everyone which account pays for the agent.</small>
            )}
            {!id.token &&
                !id.open &&
                button('Discard', async () => {
                    await discard(id);
                    const left = await loadIds(registry.genesis);
                    change(left);
                    if (!left.length) setForm('new');
                })}
            {isComplete(id) && (
                <button type="button" disabled={Boolean(busy)} onClick={() => setForm('new')}>
                    Create another Agent ID
                </button>
            )}
            {skip && !isComplete(id) && (
                <button type="button" disabled={Boolean(busy)} onClick={skip}>
                    Finish later
                </button>
            )}
        </>
    );
}
