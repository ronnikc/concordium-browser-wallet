import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Connection from '@popup/popupX/page-layouts/MainLayout/Header/components/Connection';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@popup/popupX/constants/routes', () => ({
    relativeRoutes: { prompt: { connectionRequest: { path: 'connection-request' } } },
    absoluteRoutes: { settings: { accounts: { connectedSites: { path: '/sites' } } } },
}));
jest.mock('@popup/store/account', () => ({}));
jest.mock('@popup/shared/utils/tabs', () => ({ useCurrentOpenTabUrl: () => undefined }));
jest.mock('@popup/shared/utils/account-helpers', () => ({ useSelectedCredential: () => undefined }));
jest.mock('@shared/siteAccounts', () => ({}));
jest.mock('jotai', () => ({ useAtomValue: () => ({}) }));
jest.mock('@assets/svgX/UiKit/Interface/globe-world.svg', () => 'i');
jest.mock('@assets/svgX/UiKit/Custom/indicator-horisontal-s.svg', () => 'i');

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
});
afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
});
function show(path: string, onOpen?: () => void) {
    flushSync(() =>
        root.render(
            <MemoryRouter key={path} initialEntries={[path]}>
                <Connection onOpen={onOpen} />
                <Routes>
                    <Route path="/sites" element={<p>Connected sites</p>} />
                    <Route path="*" element={<p>Home</p>} />
                </Routes>
            </MemoryRouter>
        )
    );
    flushSync(() => container.querySelector('button')?.click());
    return container.textContent;
}

test('the globe opens the connected sites', () => {
    const onOpen = jest.fn();
    expect(show('/home', onOpen)).toBe('Connected sites');
    expect(onOpen).toHaveBeenCalledTimes(1);
});

test('the globe does not lead away from an open request', () => {
    expect(show('/home')).toBe('Home');
    expect(show('/prompt/connection-request', jest.fn())).toBe('Home');
});
