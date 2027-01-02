import React, { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useLocation, useNavigate } from 'react-router-dom';
import { credentialsAtom, selectedCredentialAtom } from '@popup/store/account';
import { networkConfigurationAtom } from '@popup/store/settings';
import { mainnet, testnet } from '@shared/constants/networkConfiguration';
import { CreationStatus } from '@shared/storage/types';
import { absoluteRoutes, sendFundsRoute } from '@popup/popupX/constants/routes';
import { AccountAddress } from '@concordium/web-sdk';
import AgentWallet from './AgentWallet';
import LiveAgent from './LiveAgent';
import { AgentMode, takeResume } from './host';
import { send } from './model';
import { Robot } from './parts';

export default function AgentEntry() {
    const current = useAtomValue(selectedCredentialAtom);
    const credentials = useAtomValue(credentialsAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const [open, setOpen] = useState<AgentMode>();
    const [resume, setResume] = useState(false);
    const available =
        pathname === absoluteRoutes.home.path &&
        current?.status === CreationStatus.Confirmed &&
        [mainnet.genesisHash, testnet.genesisHash].includes(network.genesisHash);
    // The offline review stays a development tool for Testnet.
    const canReview = process.env.NODE_ENV === 'development' && network.genesisHash === testnet.genesisHash;
    useEffect(() => {
        if (!available) return;
        takeResume()
            .then((mode) => {
                if (!mode) return;
                setResume(true);
                setOpen(mode);
            })
            .catch(() => undefined);
    }, [available]);
    if (!available) return null;
    const confirmed = credentials.filter((c) => c.status === CreationStatus.Confirmed);
    const owner = AccountAddress.fromBase58(current.address);
    const close = () => {
        setOpen(undefined);
        setResume(false);
    };
    const create = () => navigate(absoluteRoutes.settings.createAccount.path);
    return (
        <>
            <button
                type="button"
                className="agent-launch"
                title="Agent wallet"
                aria-label="Agent wallet"
                onClick={() => setOpen('live')}
            >
                <Robot />
            </button>
            {open === 'live' && (
                <LiveAgent
                    key={network.genesisHash + current.address}
                    accounts={confirmed.map((c) => ({ address: c.address, name: c.credName }))}
                    close={close}
                    resume={resume}
                    create={create}
                    fund={(from, to) => navigate(sendFundsRoute(AccountAddress.fromBase58(from)), { state: { to } })}
                    review={canReview ? () => setOpen('review') : undefined}
                />
            )}
            {process.env.NODE_ENV === 'development' && canReview && open === 'review' && (
                <AgentWallet
                    key={current.address}
                    owner={current.address}
                    payers={confirmed
                        .filter((c) => !AccountAddress.isAlias(owner, AccountAddress.fromBase58(c.address)))
                        .map((c) => c.address)}
                    call={send}
                    close={close}
                    resume={resume}
                    create={create}
                />
            )}
        </>
    );
}
