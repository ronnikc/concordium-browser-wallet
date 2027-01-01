import React from 'react';
import { useTranslation } from 'react-i18next';
import Globe from '@assets/svgX/UiKit/Interface/globe-world.svg';
import Indicator from '@assets/svgX/UiKit/Custom/indicator-horisontal-s.svg';
import { useAtomValue } from 'jotai';
import { resolveSiteAccount } from '@shared/siteAccounts';
import { storedAllowlistAtom, siteAccountsAtom } from '@popup/store/account';
import { useCurrentOpenTabUrl } from '@popup/shared/utils/tabs';
import { useSelectedCredential } from '@popup/shared/utils/account-helpers';
import clsx from 'clsx';
import { Location, useLocation, useNavigate } from 'react-router-dom';
import { absoluteRoutes, relativeRoutes } from '@popup/popupX/constants/routes';

type Props = {
    hideConnection?: boolean;
    /** Called when the connected sites open. Leave it out where the owner should not leave the page. */
    onOpen?: () => void;
};

interface ConnectionLocation extends Location {
    state: {
        payload: {
            url: string;
        };
    };
}

export default function Connection({ hideConnection, onOpen }: Props) {
    const { t } = useTranslation('x', { keyPrefix: 'header.connection' });
    const nav = useNavigate();
    const allowlist = useAtomValue(storedAllowlistAtom);
    const { pathname, state } = useLocation() as ConnectionLocation;
    const currentOpenTabUrl = useCurrentOpenTabUrl();
    const url = state?.payload?.url ? new URL(state.payload.url).origin : currentOpenTabUrl;
    const selectedCred = useSelectedCredential();
    const accountAddress = selectedCred?.address;
    const waitingForConnection = pathname.includes(relativeRoutes.prompt.connectionRequest.path);

    const recent = useAtomValue(siteAccountsAtom);
    const isAccountConnectedToSite = !!(
        url &&
        accountAddress &&
        !allowlist.loading &&
        resolveSiteAccount(allowlist.value[url], recent[url], accountAddress) === accountAddress
    );
    return (
        <button
            type="button"
            disabled={!onOpen || waitingForConnection}
            onClick={() => {
                onOpen?.();
                nav(absoluteRoutes.settings.accounts.connectedSites.path);
            }}
            title={t('sites')}
            aria-label={t('sites')}
            className={clsx('main-header__connection', { hidden: hideConnection })}
        >
            <span className="main-header__connection_info">
                <Globe />
                <span
                    className={clsx('connection_status', {
                        connected: !waitingForConnection && isAccountConnectedToSite,
                        waiting: waitingForConnection,
                    })}
                >
                    <Indicator />
                </span>
            </span>
        </button>
    );
}
