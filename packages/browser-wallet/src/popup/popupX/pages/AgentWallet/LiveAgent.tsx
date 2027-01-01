import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue } from 'jotai';
import { AccountAddress, AccountInfo, CcdAmount } from '@concordium/web-sdk';
import { grpcClientAtom, networkConfigurationAtom } from '@popup/store/settings';
import { InternalMessageType } from '@messaging';
import { popupMessageHandler } from '@popup/shared/message-handler';
import { usePrivateKey } from '@popup/shared/utils/account-helpers';
import { useGetTransactionFee, useTransactionSubmit } from '@popup/shared/utils/transaction-helpers';
import { mainnet } from '@shared/constants/networkConfiguration';
import { allowHost, hostReady } from './host';
import {
    AgentError,
    AutomaticRequest,
    AutomaticState,
    callCompanion,
    exclusive,
    LiveCaps,
    findRequest,
    inEuro,
    isRemote,
    liveInstructions,
    LiveGrant,
    LiveOrder,
    LiveRules,
    LiveState,
    parseRecipients,
    paymentTransaction,
    preflight,
    release,
    reportFees,
    settle,
    Transport,
    viaRelay,
} from './live';
import { appName, askRelay, defaultRelay, RelayStatus, reloadHint } from './relay';
import Identity, { explorerLink } from './Identity';
import { AgentId, isComplete, loadIds, saveId } from './agentId';
import { fromUnits, short, toUnits } from './model';
import { registryOf } from './registry';
import { Amount, Robot, Row } from './parts';

const views = {
    identity: 'Agent ID',
    start: 'Where is your agent?',
    local: 'Agent on this computer',
    cloud: 'Agent in a browser tab or on a phone',
    limits: 'Spending limits',
    confirm: 'Permissions',
    home: 'Agent wallet',
    review: 'Approve payment',
    receipt: 'Payment details',
    activity: 'Activity',
    revoke: 'Revoke access',
    unlock: 'Automatic payments',
};
type View = keyof typeof views;
const REFRESH_INTERVAL = 4000;
const LOOKUP_INTERVAL = 2000;
const REPORT_FEES_EVERY = 60000;
const statusText: Record<LiveOrder['status'], string> = {
    pending: 'Waiting for you',
    approved: 'Not sent',
    submitted: 'Sent, waiting for finality',
    finalized: 'Paid',
    failed: 'Failed, nothing was paid',
    declined: 'Declined',
    cancelled: 'Cancelled',
    expired: 'Expired',
};
const reasonText: Record<string, string> = {
    rejected: 'The chain rejected the transaction. The network fee may have been charged.',
    not_included: 'The transaction expired before it reached a block.',
    not_signed: 'The payment was stopped before it was sent.',
    over_limit: 'The payment and its network fee are above a limit.',
    network_fee_over_limit: 'The network fee takes this payment above a limit.',
    insufficient_funds: 'The account does not hold enough for the payment and the network fee.',
    unknown_recipient: 'The recipient account does not exist on this network or is not allowed.',
};
const microCcd = (amount: CcdAmount.Type) => `${fromUnits(amount.microCcdAmount.toString(), 6)} CCD`;
const amountText = (o: LiveOrder) => `${fromUnits(o.amount, o.decimals)} ${o.asset}`;
const DAY = 86400000;
/** Below 10 CCD, network fees alone use up the account after a few payments. */
const lowBalance = BigInt(10000000);
// Each account has many addresses.
const sameRecipient = (a: LiveOrder, b: LiveOrder) =>
    AccountAddress.isAlias(AccountAddress.fromBase58(a.payTo), AccountAddress.fromBase58(b.payTo));
const known = (order: LiveOrder, orders: LiveOrder[] = []) =>
    orders.some((o) => o.id !== order.id && o.status === 'finalized' && sameRecipient(o, order));
/** An agent or a relay can ask twice for the same purchase under another order ID. Only the owner can tell. */
const paidBefore = (order: LiveOrder, orders: LiveOrder[] = []) => {
    const paid = orders.filter(
        (o) =>
            o.id !== order.id &&
            ['submitted', 'finalized'].includes(o.status) &&
            sameRecipient(o, order) &&
            o.created > Date.now() - DAY
    );
    return paid.find((o) => o.asset === order.asset && o.amount === order.amount) ?? paid[0];
};
async function automatic(request: AutomaticRequest): Promise<AutomaticState> {
    const reply: AutomaticState | undefined = await popupMessageHandler.sendInternalMessage(
        InternalMessageType.AgentWallet,
        request
    );
    if (!reply) throw new Error(reloadHint);
    if (reply.error) throw new Error(reply.error);
    return reply;
}
const messageOf = (e: unknown) => {
    if (e instanceof AgentError && e.kind === 'companion' && e.code && reasonText[e.code]) return reasonText[e.code];
    return e instanceof Error && e.message ? e.message : 'Unable to complete this step.';
};

type Draft = { per: string; daily: string; total: string; count: string; decimals: number };
const blank = (decimals: number): Draft => ({ per: '0', daily: '0', total: '0', count: '0', decimals });
// A small budget to start with. The owner approves every payment unless they choose automatic payments.
const starter: Draft = { per: '100', daily: '500', total: '2000', count: '10', decimals: 6 };
// Nobody checks an automatic payment first, so start with the cost of a few small ones.
const automaticStarter: Draft = { ...starter, per: '10', daily: '50', total: '100' };
const toDraft = (c: LiveCaps): Draft => ({
    per: fromUnits(c.per, c.decimals),
    daily: fromUnits(c.daily, c.decimals),
    total: fromUnits(c.total, c.decimals),
    count: String(c.count),
    decimals: c.decimals,
});
function toCaps(asset: string, d: Draft): LiveCaps {
    const per = toUnits(d.per || '0', d.decimals);
    const daily = toUnits(d.daily || '0', d.decimals);
    const total = toUnits(d.total || '0', d.decimals);
    if (BigInt(per) > BigInt(daily) || BigInt(daily) > BigInt(total) || !/^\d{1,3}$/.test(d.count))
        throw new Error(`Check the ${asset} limits. Per payment ≤ daily ≤ lifetime, and up to 999 payments a day.`);
    return { decimals: d.decimals, per, daily, total, count: Number(d.count) };
}

/** One CCD is worth little, so the number alone looks like a high fee. Test CCD has no value. */
function Fee({ value }: { value: bigint }) {
    const client = useAtomValue(grpcClientAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const [euro, setEuro] = useState('');
    useEffect(() => {
        let stopped = false;
        setEuro('');
        if (network.genesisHash === mainnet.genesisHash)
            client.getBlockChainParameters().then(
                (p) => !stopped && setEuro(inEuro(value, p.microGTUPerEuro)),
                () => undefined
            );
        return () => {
            stopped = true;
        };
    }, [client, network.genesisHash, value]);
    return (
        <>
            {fromUnits(value.toString(), 6)} CCD{euro && ` (${euro})`}
        </>
    );
}

type ReviewProps = {
    order: LiveOrder;
    earlier?: LiveOrder;
    /** The request passed through a relay, and the owner did not name or recently pay this account. */
    unfamiliar: boolean;
    payer: string;
    grant: LiveGrant;
    send: (op: string, args?: Record<string, unknown>) => Promise<LiveState>;
    done: (state?: LiveState) => void;
    onBusy: (busy: boolean) => void;
};
/** Mounted per order, so a refresh can never swap the payment under the approve button. */
function Review({ order, earlier, unfamiliar, payer, grant, send, done, onBusy }: ReviewProps) {
    const client = useAtomValue(grpcClientAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const transaction = useRef(paymentTransaction(order)).current;
    const fee = useGetTransactionFee()(transaction.type, transaction.payload);
    const submit = useTransactionSubmit(AccountAddress.fromBase58(payer), transaction.type);
    const key = usePrivateKey(payer);
    const locked = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    async function guarded(task: () => Promise<void>) {
        if (locked.current) return;
        locked.current = true;
        setBusy(true);
        onBusy(true);
        setError('');
        try {
            await task();
        } catch (e) {
            setError(messageOf(e));
        } finally {
            locked.current = false;
            setBusy(false);
            onBusy(false);
        }
    }
    const approve = () =>
        guarded(() =>
            exclusive(async () => {
                if (!fee || !key) throw new Error('The payer account is not ready. Try again in a moment.');
                await preflight(client, network.genesisHash, payer, order, fee, grant);
                await send('claim', { id: order.id, fee: fee.microCcdAmount.toString() });
                let recorded = false;
                try {
                    await submit(transaction.payload, fee, async (hash, expiry) => {
                        await send('signed', { id: order.id, hash, expiry: expiry.getTime() });
                        recorded = true;
                    });
                } catch {
                    if (!recorded) {
                        // Nothing was broadcast. If the companion did record the hash, the chain decides.
                        const released = await send('release', { id: order.id }).catch(() => undefined);
                        done(released);
                        return;
                    }
                    // The node may have accepted it even though the response was lost. Never send again.
                }
                done(await send('status'));
            })
        );
    return (
        <>
            <section className="aw-hero">
                <small>{network.genesisHash === mainnet.genesisHash ? 'REAL FUNDS · MAINNET' : 'TESTNET'}</small>
                <h3>{amountText(order)}</h3>
                <small>To</small>
                <code>{order.payTo}</code>
            </section>
            <section>
                <Row title="From">{short(payer)}</Row>
                <Row title="Network fee">{fee ? <Fee value={fee.microCcdAmount} /> : 'Calculating…'}</Row>
                <Row title="Order">{short(order.order)}</Row>
                <Row title="Expires">{new Date(order.expires).toLocaleTimeString()}</Row>
                <small>Merchant named by the agent. The wallet cannot verify it.</small>
                <code>{order.origin}</code>
            </section>
            {earlier && (
                <p role="alert">
                    You already sent {amountText(earlier)} to this account at{' '}
                    {new Date(earlier.created).toLocaleTimeString()}. Pay again only if you bought something twice.
                </p>
            )}
            {unfamiliar && (
                <p role="alert">
                    You have no recent payment to this account. A relay passed this request on. Compare the address
                    above with the one that the merchant shows you.
                </p>
            )}
            <p>Payments cannot be reversed. Check the recipient address with the merchant.</p>
            {error && <p role="alert">{error}</p>}
            <button type="button" className="aw-primary" disabled={busy || !fee || !key} onClick={approve}>
                {busy ? 'Sending…' : `Pay ${amountText(order)}`}
            </button>
            <button
                type="button"
                disabled={busy}
                onClick={() => guarded(async () => done(await send('decline', { id: order.id })))}
            >
                Decline
            </button>
        </>
    );
}

type Props = {
    accounts: { address: string; name: string }[];
    close: () => void;
    /** Chrome closed the window to ask for a permission while the owner was connecting an agent. */
    resume?: boolean;
    review?: () => void;
    create: () => void;
    /** Open the page of the wallet that sends CCD from one account of the owner to the other. */
    fund: (from: string, to: string) => void;
};
export default function LiveAgent({ accounts, close, resume, review, create, fund }: Props) {
    const client = useAtomValue(grpcClientAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const registry = registryOf(network.genesisHash);
    const isMainnet = network.genesisHash === mainnet.genesisHash;
    const [view, setView] = useState<View>('start');
    const [state, setState] = useState<LiveState>();
    const [ids, setIds] = useState<AgentId[]>([]);
    const [name, setName] = useState('');
    const [loaded, setLoaded] = useState(false);
    const [taken, setTaken] = useState(false);
    /** An agent on this computer that already asked to connect. */
    const [caller, setCaller] = useState('');
    const [instructions, setInstructions] = useState('');
    const [copied, setCopied] = useState('');
    const [payer, setPayer] = useState(accounts[accounts.length - 1].address);
    /** The Agent ID that the owner picked for the next connection. */
    const [chosen, choose] = useState<string>();
    /** The connected agent gets another Agent ID with another account. Until that is approved, nothing changes. */
    const [switching, setSwitching] = useState(false);
    const [limits, setLimits] = useState<Record<string, Draft>>({ CCD: starter });
    const [asset, setAsset] = useState('CCD');
    const [anyone, setAnyone] = useState(true);
    const [list, setList] = useState('');
    const [days, setDays] = useState('30');
    const [auto, setAuto] = useState(false);
    const [session, setSession] = useState<AutomaticState>({ active: false });
    const [passcode, setPasscode] = useState('');
    const [rules, setRules] = useState<LiveRules>();
    const [selected, pick] = useState<LiveOrder>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [offline, setOffline] = useState('');
    const [relay, setRelay] = useState<RelayStatus>({});
    const [outdated, setOutdated] = useState(false);
    const [relayAddress, setRelayAddress] = useState(defaultRelay);
    const [code, setCode] = useState('');
    const gate = useRef(false);
    const paying = useRef(false);
    const dialog = useRef<HTMLDialogElement>(null);
    const grant = state?.grant ?? undefined;
    const usable =
        !switching && grant && grant.network === network.genesisHash && accounts.some((a) => a.address === grant.payer);
    const holder = switching ? payer : grant?.payer ?? payer;
    /** The agent is outside this computer, connected or about to be. */
    const remote = relay.asking ?? relay.connected;
    const [balance, setBalance] = useState<{ holder: string; info: AccountInfo }>();
    // An answer about another account can arrive late. Never show it for this one.
    const info = balance?.holder === holder ? balance.info : undefined;
    // The owner of the ID fills up the agent's account. Without an ID it is the first other account.
    const source =
        ids.find(
            (id) =>
                id.token && id.payer === holder && id.owner !== holder && accounts.some((a) => a.address === id.owner)
        )?.owner ?? accounts.find((a) => a.address !== holder)?.address;
    const isLow = info && info.accountAvailableBalance.microCcdAmount < lowBalance;
    useEffect(() => {
        let stopped = false;
        client.getAccountInfo(AccountAddress.fromBase58(holder)).then(
            (next) => !stopped && setBalance({ holder, info: next }),
            () => undefined
        );
        return () => {
            stopped = true;
        };
    }, [client, holder, view === 'home', state?.epoch]);

    function go(page: View) {
        setView(page);
        if (!['limits', 'confirm'].includes(page)) setSwitching(false);
        setError('');
        setPasscode('');
        if (dialog.current) dialog.current.scrollTop = 0;
    }
    async function run(task: () => Promise<void> | void) {
        if (gate.current) return;
        gate.current = true;
        setBusy(true);
        setError('');
        try {
            await task();
        } catch (e) {
            setError(messageOf(e));
        } finally {
            gate.current = false;
            setBusy(false);
        }
    }
    // A rejected form keeps its message until the owner changes the input.
    useEffect(() => setError(''), [limits, anyone, list, days, auto, passcode, code, relayAddress]);

    function askLimits(host: string) {
        setName(appName(host));
        go('limits');
    }
    const epoch = state?.epoch;
    const send = useCallback(
        async (op: string, args: Record<string, unknown> = {}, transport?: Transport) => {
            // Stop at once, even when the companion does not answer.
            if (['configure', 'lock', 'revoke'].includes(op)) setSession(await automatic({ action: 'stop' }));
            const bound = ['configure', 'claim', 'signed', 'decline', 'revoke'].includes(op);
            const next = await callCompanion(op, bound ? { epoch, ...args } : args, transport);
            setState(next);
            return next;
        },
        [epoch]
    );

    useEffect(() => {
        const node = dialog.current;
        node?.showModal();
        let cancelled = false;
        (async () => {
            liveInstructions().then(setInstructions, () => setError('Cannot prepare the instructions.'));
            const saved = await loadIds(network.genesisHash);
            const cloud = await askRelay({ action: 'status' }).catch((e): RelayStatus => {
                setOutdated(messageOf(e) === reloadHint);
                return {};
            });
            const far = await isRemote();
            const next = far || hostReady() ? await callCompanion('status').catch(() => undefined) : undefined;
            if (cancelled) return;
            setRelay(cloud);
            if (cloud.connected) setRelayAddress(cloud.connected.url);
            setIds(saved);
            const ready = saved.find((id) => isComplete(id) && accounts.some((a) => a.address === id.payer));
            if (ready) setPayer(ready.payer);
            if (!next?.grant) {
                // The owner left to look up a recipient after the code was accepted.
                if (cloud.asking) {
                    askLimits(cloud.asking.host);
                    return;
                }
                // A new agent gets its ID first. The owner can skip that.
                if (!ready && !resume) go('identity');
                // Chrome asks for its permission while the owner sets up an agent on this computer.
                if (resume) go('local');
                return;
            }
            setState(next);
            setSession(await automatic({ action: 'status' }));
            go('home');
        })()
            .catch(() => setError('Cannot read the saved connection.'))
            .finally(() => setLoaded(true));
        return () => {
            cancelled = true;
            node?.close();
        };
    }, []);

    function reviewPermissions() {
        setRules({
            assets: Object.fromEntries(Object.entries(limits).map(([a, d]) => [a, toCaps(a, d)])),
            recipients: anyone ? null : parseRecipients(list),
            expires: Number(days) ? Date.now() + Number(days) * 86400000 : 0,
            automatic: auto,
        });
        go('confirm');
    }
    // Wait for the agent to finish its setup, then show its request.
    const waiting = loaded && ['start', 'local'].includes(view) && !grant && hostReady();
    useEffect(() => {
        if (!waiting) return undefined;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        async function look() {
            const found = await findRequest().catch(() => undefined);
            if (stopped) return;
            if (found?.requested) {
                setName(found.requested);
                setTaken(found.connected);
                // The owner may want to connect another one, so the first page only mentions it.
                setCaller(found.requested);
                if (view === 'local') reviewPermissions();
            } else timer = setTimeout(look, LOOKUP_INTERVAL);
        }
        look();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [waiting, view]);

    // Keep the inbox current and reconcile sent payments with the chain while the dialog is open.
    const watching = Boolean(usable) && ['home', 'activity', 'receipt'].includes(view);
    useEffect(() => {
        if (!watching) return undefined;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        let reported = 0;
        async function tick() {
            try {
                const background = await automatic({ action: 'status' });
                const cloud = await askRelay({ action: 'status' }).catch((): RelayStatus => ({}));
                let next = await callCompanion('status');
                // The background does this itself while it pays automatically.
                // eslint-disable-next-line no-await-in-loop
                for (const order of background.active ? [] : next.orders.filter((o) => o.status === 'submitted'))
                    next = (await settle(client, order).catch(() => undefined)) ?? next;
                if (!background.active && next.grant && Date.now() - reported > REPORT_FEES_EVERY) {
                    reported = Date.now();
                    // Only information for the agent. An earlier companion does not know it.
                    reportFees(client, next.grant).catch(() => undefined);
                }
                if (stopped || paying.current) return;
                setOffline('');
                setSession(background);
                setRelay(cloud);
                setState(next);
                pick((old) => next.orders.find((o) => o.id === old?.id) ?? old);
            } catch (e) {
                if (!stopped) setOffline(messageOf(e));
            } finally {
                if (!stopped) timer = setTimeout(tick, REFRESH_INTERVAL);
            }
        }
        tick();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [watching, client]);

    function button(text: string, fn: () => void | Promise<void>, primary = false, disabled = false) {
        return (
            <button
                type="button"
                className={primary ? 'aw-primary' : ''}
                disabled={busy || disabled}
                onClick={() => run(fn)}
            >
                {text}
            </button>
        );
    }
    const jump = (title: string, page: View, primary = false) => button(title, () => go(page), primary);
    function show(order: LiveOrder) {
        pick(order);
        go(order.status === 'pending' ? 'review' : 'receipt');
    }
    /** An automatic payment needs an end date. It starts with named recipients, and the owner can allow any account. */
    function chooseMode(value: boolean) {
        setAuto(value);
        if (!value) return;
        setAnyone(false);
        setLimits((l) => (l.CCD === starter ? { ...l, CCD: automaticStarter } : l));
        setDays((d) => (d === '0' ? '30' : d));
    }
    function edit() {
        if (grant) {
            setLimits(Object.fromEntries(Object.entries(grant.rules.assets).map(([a, c]) => [a, toDraft(c)])));
            setAnyone(grant.rules.recipients === null);
            // A text field drops line breaks, which would join the addresses.
            setList(grant.rules.recipients?.join(', ') ?? '');
            setAuto(Boolean(grant.rules.automatic));
            if (grant.rules.automatic) setDays((d) => (d === '0' ? '30' : d));
        }
        setAsset('CCD');
        go('limits');
    }
    const finished = ids.filter((i) => isComplete(i) && accounts.some((a) => a.address === i.payer));
    function profileOf(id?: AgentId) {
        if (!id?.token || !registry) return undefined;
        return { token: id.token, contract: `<${registry.index},${registry.subindex}>`, owner: id.owner };
    }
    /** The ID that the owner picked, or the newest finished one that names this account as its payer. */
    const nextId =
        finished.find((i) => i.key === chosen && i.payer === payer) ?? finished.find((i) => i.payer === payer);
    function pickId(id: AgentId) {
        choose(id.key);
        setPayer(id.payer);
    }
    /** Another account means new permissions, because the wallet counts the spending of each account on its own. */
    function switchTo(id: AgentId) {
        if (!grant) return;
        if (state?.orders.some((o) => ['approved', 'submitted'].includes(o.status)))
            throw new Error('A payment is not final yet. Try again in a moment.');
        edit();
        setList(grant.rules.recipients?.filter((r) => r !== id.payer).join(', ') ?? '');
        setName(grant.name);
        pickId(id);
        setTaken(true);
        setSwitching(true);
    }
    const latest = state?.orders[0];
    const pending = state?.orders.find((o) => o.status === 'pending');
    const stuck = state?.orders.find((o) => o.status === 'approved');
    const heldTokens = info?.accountTokens.map((t) => ({ id: t.id.toString(), decimals: t.state.balance.decimals }));
    const addable = heldTokens?.filter((t) => !limits[t.id]) ?? [];
    const paysItself = Boolean(grant?.rules.automatic && session.active);
    const active = grant && !grant.paused && (!grant.rules.expires || grant.rules.expires > Date.now());

    const copyInstructions = (title: string, primary = false) =>
        button(
            copied || title,
            async () => {
                try {
                    await navigator.clipboard.writeText(instructions);
                } catch {
                    throw new Error(
                        `Could not copy. ${primary ? 'Open the instructions below and copy them.' : 'Try again.'}`
                    );
                }
                setCopied('Copied. Copy again');
                if (!hostReady()) await allowHost('live');
            },
            primary,
            !instructions
        );
    function status() {
        if (!active) return 'Paused';
        if (!grant.rules.automatic) return 'You approve each payment';
        return paysItself ? 'Pays automatically' : 'Automatic payments are off';
    }
    const agentId = usable
        ? grant.agentId ?? profileOf(finished.find((i) => i.payer === grant.payer))
        : profileOf(nextId);
    const passcodeInput = (
        <label>
            Wallet passcode
            <input type="password" autoComplete="off" value={passcode} onChange={(e) => setPasscode(e.target.value)} />
        </label>
    );
    const automaticNote = (
        <small>
            The wallet keeps the key of this one account in memory while Chrome is running, also when you close this
            window. After you restart Chrome, enter your passcode here to turn it on again.
        </small>
    );

    function body() {
        switch (view) {
            case 'identity':
                return (
                    registry && (
                        <Identity
                            accounts={accounts}
                            payer={usable ? grant.payer : undefined}
                            registry={registry}
                            ids={ids}
                            change={setIds}
                            current={usable ? grant.agentId?.token : undefined}
                            select={(id) => {
                                if (usable) return;
                                pickId(id);
                                // Remember it, because the owner often leaves the wallet before the agent asks.
                                saveId(id).catch(() => undefined);
                            }}
                            next={(id) => {
                                if (!usable)
                                    return {
                                        text: 'Connect your agent',
                                        go: async () => {
                                            // The first one in the list is the one that a new agent gets.
                                            await saveId(id);
                                            setIds(await loadIds(network.genesisHash));
                                            pickId(id);
                                            go('start');
                                        },
                                    };
                                if (id.token === grant.agentId?.token) return undefined;
                                if (!accounts.some((a) => a.address === id.payer)) return undefined;
                                if (id.payer !== grant.payer)
                                    return { text: `Use this ID for ${grant.name}`, go: () => switchTo(id) };
                                return {
                                    text: `Use this ID for ${grant.name}`,
                                    go: async () => {
                                        const { paused, ...profile } = grant;
                                        await send('configure', {
                                            profile: { ...profile, agentId: profileOf(id) },
                                        });
                                        go('home');
                                    },
                                };
                            }}
                            skip={usable ? undefined : () => go('start')}
                            create={create}
                        />
                    )
                );
            case 'start':
                return (
                    <>
                        {caller && (
                            <>
                                <p role="status">{caller} on this computer wants to connect.</p>
                                {button(`Review ${caller}`, reviewPermissions, true)}
                            </>
                        )}
                        <button type="button" className="aw-choice" disabled={busy} onClick={() => go('cloud')}>
                            <strong>In a browser tab or on a phone</strong>
                            <small>Claude or ChatGPT on the web. You install nothing else.</small>
                        </button>
                        <button type="button" className="aw-choice" disabled={busy} onClick={() => go('local')}>
                            <strong>On this computer</strong>
                            <small>
                                An app that can run commands, such as Claude Code or Codex. It installs a small helper
                                program.
                            </small>
                        </button>
                        <small>
                            Your agent can only ask to pay. You approve each payment here, unless you allow automatic
                            payments. Your keys stay in this wallet.
                        </small>
                        {!grant && jump('Agent ID', 'identity')}
                        {review && button('Open offline review', review)}
                    </>
                );
            case 'local':
                return (
                    <>
                        <section className="aw-hero">
                            <Robot />
                            <h3>Your agent does the setup</h3>
                            <p>Copy the instructions and paste them into the AI agent on this computer.</p>
                        </section>
                        {copyInstructions('Copy instructions', true)}
                        <section>
                            <ol>
                                <li>
                                    Paste them into Claude Desktop (Code tab), ChatGPT Desktop, Antigravity or another
                                    agent that can run commands.
                                </li>
                                <li>Let the agent finish. It may ask before it runs a command.</li>
                                <li>Come back here and approve the connection.</li>
                            </ol>
                        </section>
                        {!grant && jump('My agent is in a browser tab or on a phone', 'cloud')}
                        {!grant && copied && <small role="status">Waiting for your agent…</small>}
                        <details>
                            <summary>Read the instructions</summary>
                            <code>{instructions}</code>
                        </details>
                    </>
                );
            case 'cloud':
                return (
                    <>
                        <p>
                            A relay passes the requests of your agent on to this wallet. The app needs a setting for
                            custom connectors.
                        </p>
                        <section>
                            <ol>
                                <li>
                                    In the settings of your agent app, add a custom connector with this address:
                                    <code>{relayAddress.replace(/\/$/, '')}/mcp</code>
                                </li>
                                <li>Connect it. The app opens a page that shows a code.</li>
                                <li>Type the code here.</li>
                            </ol>
                        </section>
                        {button(copied || 'Copy the address', async () => {
                            await navigator.clipboard.writeText(`${relayAddress.replace(/\/$/, '')}/mcp`);
                            setCopied('Copied. Copy again');
                        })}
                        <label>
                            Code
                            <input
                                value={code}
                                placeholder="ABCD-EFGH"
                                autoComplete="off"
                                spellCheck={false}
                                maxLength={12}
                                onChange={(e) => setCode(e.target.value)}
                            />
                        </label>
                        <p>
                            Only type a code from a page that you opened yourself, a moment ago. Anyone who sends you a
                            code wants to spend your money.
                        </p>
                        {button(
                            'Continue',
                            async () => {
                                const next = await askRelay({ action: 'pair', url: relayAddress, code });
                                setRelay(next);
                                setCode('');
                                if (next.asking) askLimits(next.asking.host);
                            },
                            true,
                            !code
                        )}
                        <details>
                            <summary>Use another relay</summary>
                            <label>
                                Relay address
                                <input value={relayAddress} onChange={(e) => setRelayAddress(e.target.value)} />
                            </label>
                        </details>
                        <small>
                            The relay sees each request, its amount and recipient, this account and your limits. It
                            cannot pay or change your limits. You approve each payment here, unless you allow automatic
                            payments.
                        </small>
                    </>
                );
            case 'limits':
                return (
                    <>
                        <label>
                            When the agent wants to pay
                            <select
                                value={auto ? 'auto' : 'ask'}
                                onChange={(e) => chooseMode(e.target.value === 'auto')}
                            >
                                <option value="ask">Ask me every time</option>
                                <option value="auto" disabled={accounts.length < 2}>
                                    Pay automatically within the limits
                                </option>
                            </select>
                        </label>
                        {accounts.length < 2 && (
                            <small>Automatic payments need a separate account for the agent.</small>
                        )}
                        <label>
                            Asset
                            <select value={asset} onChange={(e) => setAsset(e.target.value)}>
                                {Object.keys(limits).map((a) => (
                                    <option key={a}>{a}</option>
                                ))}
                            </select>
                        </label>
                        <div className="aw-grid">
                            {(['per', 'daily', 'total', 'count'] as const).map((field, i) => (
                                <Amount
                                    key={asset + field}
                                    label={['Per payment', 'Daily limit', 'Lifetime limit', 'Payments / day'][i]}
                                    value={limits[asset][field]}
                                    change={(v) => setLimits({ ...limits, [asset]: { ...limits[asset], [field]: v } })}
                                />
                            ))}
                        </div>
                        <small>
                            Zero blocks spending. Network fees count towards the daily and lifetime CCD limits. Daily
                            limits reset at midnight UTC.
                        </small>
                        {addable.length > 0 && (
                            <label>
                                Add a token
                                <select
                                    value=""
                                    onChange={(e) => {
                                        const token = addable.find((t) => t.id === e.target.value);
                                        if (!token) return;
                                        setLimits({ ...limits, [token.id]: blank(token.decimals) });
                                        setAsset(token.id);
                                    }}
                                >
                                    <option value="">Choose a token held by the payer</option>
                                    {addable.map((t) => (
                                        <option key={t.id}>{t.id}</option>
                                    ))}
                                </select>
                            </label>
                        )}
                        <label>
                            Recipients
                            <select
                                value={anyone ? 'any' : 'some'}
                                onChange={(e) => setAnyone(e.target.value === 'any')}
                            >
                                <option value="some">Only these accounts</option>
                                <option value="any">Any account</option>
                            </select>
                        </label>
                        {auto && anyone && (
                            <p role="alert">
                                The wallet then pays anyone the agent names, without asking you. The limits are your
                                only protection, so keep them low.
                            </p>
                        )}
                        {!anyone && (
                            <label>
                                Concordium addresses, comma separated
                                <input value={list} onChange={(e) => setList(e.target.value)} />
                            </label>
                        )}
                        <label>
                            Access ends after
                            <select value={days} onChange={(e) => setDays(e.target.value)}>
                                <option value="1">1 day</option>
                                <option value="7">7 days</option>
                                <option value="30">30 days</option>
                                <option value="0" disabled={auto}>
                                    Until revoked
                                </option>
                            </select>
                        </label>
                        {button('Continue', reviewPermissions, true)}
                    </>
                );
            case 'confirm':
                return (
                    rules && (
                        <>
                            {!usable && (
                                <section className="aw-hero">
                                    <Robot />
                                    <h3>{switching ? `Another account for ${name}` : `${name} wants to connect`}</h3>
                                    {remote && <p>It opens {remote.host} when you connect it.</p>}
                                    <p>
                                        {remote
                                            ? `Its requests come through ${new URL(remote.url).host}. It can ask to pay`
                                            : 'It runs on this computer. It can ask to pay'}
                                        {rules.automatic
                                            ? ', and the wallet pays within these limits.'
                                            : ', and you approve each payment here.'}
                                    </p>
                                </section>
                            )}
                            {!usable && finished.length > 1 && (
                                <label>
                                    Agent ID
                                    <select
                                        value={nextId?.key ?? ''}
                                        onChange={(e) => {
                                            const id = finished.find((i) => i.key === e.target.value);
                                            if (id) pickId(id);
                                        }}
                                    >
                                        {!nextId && <option value="">None for this account</option>}
                                        {finished.map((i) => (
                                            <option value={i.key} key={i.key}>
                                                #{i.token} · {i.name}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            )}
                            {!usable && (
                                <label>
                                    Pay from
                                    <select value={payer} onChange={(e) => setPayer(e.target.value)}>
                                        {accounts.map((a) => (
                                            <option value={a.address} key={a.address}>
                                                {a.name ? `${a.name} · ${short(a.address)}` : short(a.address)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            )}
                            <section>
                                <Row title="Network">{isMainnet ? 'Mainnet · real funds' : 'Testnet'}</Row>
                                <Row title="Payments">
                                    {rules.automatic ? 'Automatic, without asking' : 'You approve each one'}
                                </Row>
                                {usable && <Row title="Pays from">{short(grant.payer)}</Row>}
                                {info && <Row title="This account holds">{microCcd(info.accountAvailableBalance)}</Row>}
                                {agentId && <Row title="Agent ID">#{agentId.token}</Row>}
                                {Object.entries(rules.assets).map(([a, c]) => (
                                    <React.Fragment key={a}>
                                        <Row title="Per payment, up to">
                                            {fromUnits(c.per, c.decimals)} {a}
                                        </Row>
                                        <Row title="Per day, up to">
                                            {fromUnits(c.daily, c.decimals)} {a} · {c.count} payments
                                        </Row>
                                        <Row title="In total, up to">
                                            {fromUnits(c.total, c.decimals)} {a}
                                        </Row>
                                    </React.Fragment>
                                ))}
                                <Row title="Recipients">{rules.recipients?.map(short).join(', ') || 'Any account'}</Row>
                                <Row title="Access ends">
                                    {rules.expires
                                        ? new Date(rules.expires).toLocaleDateString()
                                        : 'When you revoke it'}
                                </Row>
                            </section>
                            {relay.asking && !usable && (
                                <p role="alert">
                                    Connect only if you started this in your own agent app a moment ago. If someone sent
                                    you the code, select Not now.
                                </p>
                            )}
                            {!usable && !remote && taken && (
                                <small>This replaces the permissions this computer has now.</small>
                            )}
                            {rules.automatic && (
                                <>
                                    {!rules.recipients && (
                                        <p role="alert">
                                            {remote
                                                ? 'The agent, or someone who took over the relay, could send money to anyone without you, up to these limits.'
                                                : 'The agent can send money to anyone without asking you, up to these limits.'}
                                        </p>
                                    )}
                                    {remote && rules.recipients && (
                                        <p role="alert">
                                            If someone took over the relay, they could ask for payments without you. The
                                            wallet pays only the accounts above, up to these limits.
                                        </p>
                                    )}
                                    {automaticNote}
                                    {passcodeInput}
                                </>
                            )}
                            {button(
                                usable || switching ? 'Save permissions' : 'Approve connection',
                                async () => {
                                    const joining = !usable && Boolean(relay.asking);
                                    if (rules.automatic) await automatic({ action: 'verify', passcode });
                                    const { client: agent, epoch: fresh } =
                                        usable && state ? state : await send('pair', {}, remote && viaRelay);
                                    await send('configure', {
                                        epoch: fresh,
                                        profile: {
                                            name: usable ? grant.name : name,
                                            payer: usable ? grant.payer : payer,
                                            network: network.genesisHash,
                                            client: agent,
                                            rules,
                                            ...(agentId ? { agentId } : {}),
                                        },
                                    });
                                    if (joining)
                                        try {
                                            setRelay(await askRelay({ action: 'connect', expires: rules.expires }));
                                        } catch (e) {
                                            // The app got no access, so nothing stays connected.
                                            await send('revoke').catch(() => undefined);
                                            setState(undefined);
                                            setRelay({});
                                            go('cloud');
                                            throw e;
                                        }
                                    go('home');
                                    if (rules.automatic) setSession(await automatic({ action: 'start', passcode }));
                                },
                                true,
                                rules.automatic && !passcode
                            )}
                            <div className="aw-grid">
                                {jump('Change limits', 'limits')}
                                {usable || switching
                                    ? jump('Cancel', 'home')
                                    : button('Not now', async () => {
                                          if (relay.asking) await askRelay({ action: 'cancel' });
                                          close();
                                      })}
                                {!usable && !switching && !remote && copyInstructions('Copy instructions')}
                            </div>
                            {!usable &&
                                !switching &&
                                !remote &&
                                jump('My agent is in a browser tab or on a phone', 'cloud')}
                        </>
                    )
                );
            case 'home':
                if (!usable)
                    return (
                        <>
                            <p>
                                {grant?.name} is connected to an account on another network or in another wallet. Switch
                                back to it, or let the agent use this one instead.
                            </p>
                            {button(
                                `Use it on ${isMainnet ? 'Mainnet' : 'Testnet'}`,
                                () => {
                                    if (relay.connected) {
                                        // Keep the recipients that the owner named before.
                                        edit();
                                        setName(grant?.name ?? '');
                                        return;
                                    }
                                    setName(grant?.name ?? '');
                                    setTaken(true);
                                    reviewPermissions();
                                },
                                true
                            )}
                            {jump('Revoke access', 'revoke')}
                        </>
                    );
                return (
                    <>
                        <section className="aw-hero">
                            <div className="aw-row">
                                <Robot />
                                <strong>{status()}</strong>
                            </div>
                            <h3>{grant.name}</h3>
                            <code>{grant.payer}</code>
                        </section>
                        {offline && <p role="alert">{offline} Trying again.</p>}
                        {relay.connected?.ended && (
                            <p role="alert">
                                The relay has ended this connection. Revoke access here, then connect your agent again.
                            </p>
                        )}
                        {active && grant.rules.automatic && !session.active && (
                            <>
                                <p>
                                    {session.ended ? `${session.ended} ` : ''}Requests wait for your approval until you
                                    turn automatic payments on.
                                </p>
                                {jump('Turn on automatic payments', 'unlock', !pending)}
                            </>
                        )}
                        {isLow && (
                            <>
                                <p>
                                    {info.accountAvailableBalance.microCcdAmount
                                        ? 'The agent’s account is almost empty. Each payment also needs CCD for the network fee.'
                                        : 'The agent’s account is empty. It pays from its own account, not from yours.'}
                                </p>
                                {source && button('Add funds', () => fund(source, grant.payer), !pending)}
                            </>
                        )}
                        {pending && !paysItself && button(`Review ${amountText(pending)}`, () => show(pending), true)}
                        {stuck && button('Check unsent payment', () => show(stuck))}
                        <section>
                            {info && <Row title="CCD available">{microCcd(info.accountAvailableBalance)}</Row>}
                            {relay.connected && !relay.connected.ended && (
                                <Row title={`Through ${new URL(relay.connected.url).host}`}>
                                    {relay.connected.online ? 'Connected' : 'Connecting…'}
                                </Row>
                            )}
                            <Row title="Agent ID">
                                {grant.agentId && registry ? (
                                    <a
                                        href={explorerLink(registry, grant.agentId.token)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                    >
                                        #{grant.agentId.token} ↗
                                    </a>
                                ) : (
                                    'None yet'
                                )}
                            </Row>
                            {Object.entries(grant.rules.assets).map(([a, c]) => (
                                <Row title={`${a} today`} key={a}>
                                    {fromUnits(state?.books[a]?.today ?? '0', c.decimals)} /{' '}
                                    {fromUnits(c.daily, c.decimals)}
                                </Row>
                            ))}
                        </section>
                        {!pending && active && !grant.rules.automatic && (
                            <small>No request waiting. New ones appear here automatically.</small>
                        )}
                        {paysItself && (
                            <small>
                                {pending || latest?.status === 'submitted'
                                    ? 'Paying now…'
                                    : 'You can close this window. Payments continue while Chrome is running.'}
                            </small>
                        )}
                        <div className="aw-grid">
                            {jump('Activity', 'activity')}
                            {button('Edit limits', edit)}
                            {jump('Agent ID', 'identity')}
                            {source && !isLow && button('Add funds', () => fund(source, grant.payer))}
                            {!remote && jump('Setup instructions', 'local')}
                            {jump('Revoke access', 'revoke')}
                        </div>
                        {grant.paused
                            ? button(
                                  'Resume with the same limits',
                                  async () => {
                                      const { paused, ...profile } = grant;
                                      await send('configure', { profile });
                                  },
                                  true
                              )
                            : button('Pause agent', async () => {
                                  await send('lock');
                              })}
                    </>
                );
            case 'unlock':
                return (
                    grant && (
                        <>
                            <p>
                                {grant.name} can then pay{' '}
                                {grant.rules.recipients?.map(short).join(', ') ?? 'any account'} without asking you,
                                within the limits you approved.
                            </p>
                            {automaticNote}
                            {passcodeInput}
                            {button(
                                'Turn on',
                                async () => {
                                    setSession(await automatic({ action: 'start', passcode }));
                                    go('home');
                                },
                                true,
                                !passcode
                            )}
                        </>
                    )
                );
            case 'review':
                return (
                    selected &&
                    grant && (
                        <Review
                            key={selected.id}
                            order={selected}
                            earlier={paidBefore(selected, state?.orders)}
                            unfamiliar={Boolean(remote) && !grant.rules.recipients && !known(selected, state?.orders)}
                            payer={grant.payer}
                            grant={grant}
                            send={send}
                            onBusy={(value) => {
                                paying.current = value;
                                setBusy(value);
                            }}
                            done={(next) => {
                                const order = next?.orders.find((o) => o.id === selected.id);
                                if (order) show(order);
                                else go('activity');
                            }}
                        />
                    )
                );
            case 'receipt':
                return (
                    selected && (
                        <>
                            <section className="aw-hero">
                                <small>{statusText[selected.status].toUpperCase()}</small>
                                <h3>{amountText(selected)}</h3>
                                <code>{selected.payTo}</code>
                            </section>
                            <section>
                                <Row title="Payer">{short(selected.payer)}</Row>
                                <Row title="Order">{short(selected.order)}</Row>
                                {selected.fee && (
                                    <Row title={selected.status === 'finalized' ? 'Network fee' : 'Network fee, up to'}>
                                        <Fee value={BigInt(selected.fee)} />
                                    </Row>
                                )}
                                <small>{selected.origin}</small>
                                {selected.hash && (
                                    <>
                                        <small>Transaction</small>
                                        <code>{selected.hash}</code>
                                        <a
                                            href={`${network.ccdScanUrl}transactions?dcount=1&dentity=transaction&dhash=${selected.hash}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                        >
                                            View on CCDScan ↗
                                        </a>
                                    </>
                                )}
                                {selected.reason && <p>{reasonText[selected.reason] ?? selected.reason}</p>}
                            </section>
                            {selected.status === 'submitted' && (
                                <p>Do not pay again. The wallet keeps checking and updates this page.</p>
                            )}
                            {selected.status === 'approved' && (
                                <>
                                    <p>The wallet closed before this payment was signed. Nothing was sent.</p>
                                    {button('Release the reserved amount', async () => {
                                        const next = await exclusive(() => release(selected));
                                        setState(next);
                                        const order = next.orders.find((o) => o.id === selected.id);
                                        if (order) show(order);
                                    })}
                                </>
                            )}
                            {jump('Done', 'home', true)}
                        </>
                    )
                );
            case 'activity':
                return (
                    <>
                        {!state?.orders.length && <p>No payments yet.</p>}
                        {state?.orders.map((o) => (
                            <button type="button" key={o.id} onClick={() => show(o)}>
                                <Row title={statusText[o.status]}>{amountText(o)}</Row>
                                <small>{o.origin}</small>
                            </button>
                        ))}
                        {jump('Back', 'home')}
                    </>
                );
            case 'revoke':
                return (
                    <>
                        <p>
                            Disconnect the agent. It cannot ask for payments until you approve it again. Spending
                            history stays on this computer. Payments already sent cannot be recalled.
                        </p>
                        {button(
                            'Revoke connection',
                            async () => {
                                await send('revoke');
                                setState(undefined);
                                setRelay({});
                                setLimits({ CCD: starter });
                                setAnyone(true);
                                setList('');
                                setCopied('');
                                go('start');
                            },
                            true
                        )}
                        {jump('Cancel', 'home')}
                    </>
                );
            default:
                return null;
        }
    }
    let fallback: View = 'start';
    if (usable) fallback = 'home';
    else if (view === 'limits') fallback = rules ? 'confirm' : 'start';
    else if (grant) fallback = 'home';
    const shut = () => {
        if (!paying.current) close();
    };
    return createPortal(
        <dialog
            className="aw"
            aria-labelledby="aw-heading"
            ref={dialog}
            onCancel={(e) => {
                e.preventDefault();
                shut();
            }}
        >
            <div className="aw-top">
                <span>AGENT WALLET · {isMainnet ? 'MAINNET' : 'TESTNET'}</span>
                <button type="button" aria-label="Close agent wallet" onClick={shut}>
                    ×
                </button>
            </div>
            <h2 id="aw-heading">{views[view]}</h2>
            {outdated && <p role="alert">{reloadHint}</p>}
            {loaded ? body() : <p role="status">Loading…</p>}
            {error && !(outdated && error === reloadHint) && <p role="alert">{error}</p>}
            {loaded && view !== fallback && view !== 'confirm' && (view !== 'identity' || usable) && (
                <button className="aw-return" type="button" disabled={busy} onClick={() => go(fallback)}>
                    {fallback === 'home' ? 'Return to dashboard' : 'Back'}
                </button>
            )}
        </dialog>,
        document.body
    );
}
