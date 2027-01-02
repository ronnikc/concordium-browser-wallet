import { InternalMessageType, WalletMessage } from '@messaging';

/** The owner can change it. The relay is open source, so anyone can run one. */
export const defaultRelay = 'https://relay.agent-os-protocol.com';

type CompanionMessage = { op: string; args: Record<string, unknown>; auth?: string };
export type RelayRequest =
    | { action: 'status' | 'cancel' }
    | { action: 'pair'; url: string; code: string }
    | { action: 'connect'; expires: number }
    | { action: 'call'; message: CompanionMessage };
/** The relay reports the host that the agent app returns to. It checked that itself, so it is only as good as the relay. */
export type RelayApp = { url: string; host: string };
/** Raise it when the window and the background no longer work with those of an earlier version. */
export const relayVersion = 3;
export type RelayStatus = {
    version?: number;
    /** The owner typed the code of this app and has not decided yet. */
    asking?: RelayApp;
    connected?: RelayApp & { online: boolean; ended: boolean };
};

export const relayRequest = (payload: RelayRequest) =>
    chrome.runtime.sendMessage(new WalletMessage(InternalMessageType.AgentRelay, payload));

/** After an update Chrome keeps running the old background until the owner reloads the extension. */
export const reloadHint =
    'Chrome still runs a part of the earlier version. Open chrome://extensions and select the reload arrow of this wallet. Then try again.';

/** Ask the background, which holds the connection to the relay. */
export async function askRelay(payload: RelayRequest): Promise<RelayStatus> {
    const reply = await relayRequest(payload);
    if (!reply || (reply.result && reply.result.version !== relayVersion)) throw new Error(reloadHint);
    if (reply.error) throw new Error(reply.error);
    return reply.result;
}

/** The names of the apps that people know. The app itself could claim any name, so it is never shown. */
export function appName(host: string) {
    if (['claude.ai', 'claude.com'].includes(host)) return 'Claude';
    if (host === 'chatgpt.com') return 'ChatGPT';
    if (['localhost', '127.0.0.1'].includes(host)) return 'App on this computer';
    return host.slice(0, 40);
}

const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
/** Codes have eight characters without lookalikes, shown as ABCD-EFGH. */
export function parseCode(text: string) {
    const code = text.toUpperCase().replace(/[\s-]/g, '');
    if (code.length !== 8 || Array.from(code).some((c) => !alphabet.includes(c)))
        throw new Error('Type the eight characters that the page of your agent app shows.');
    return code;
}

/** An address without a path. Without encryption only a relay on this computer is safe. */
export function parseRelay(text: string) {
    let url: URL;
    try {
        url = new URL(text.trim());
    } catch {
        throw new Error('This is not a relay address.');
    }
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !local) || url.username || url.password || url.search || url.hash)
        throw new Error('The relay address must start with https://.');
    if (url.pathname !== '/') throw new Error('Enter the relay address without a path.');
    return url.origin;
}
