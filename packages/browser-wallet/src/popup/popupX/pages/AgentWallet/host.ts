export type AgentMode = 'live' | 'review';
const resumeKey = 'agentWalletResume';

/** Chrome adds the native messaging functions only to pages that load after the permission is granted. */
export const hostReady = () => typeof chrome.runtime.sendNativeMessage === 'function';

/** Ask for the optional permission, then reload into the pairing step. The prompt may also close the popup. */
export async function allowHost(mode: AgentMode) {
    await chrome.storage.session.set({ [resumeKey]: mode });
    const granted = await chrome.permissions.request({ permissions: ['nativeMessaging'] });
    if (!granted) {
        await chrome.storage.session.remove(resumeKey);
        throw new Error('Local companion permission declined.');
    }
    window.location.reload();
}

export async function takeResume(): Promise<AgentMode | undefined> {
    const mode = (await chrome.storage.session.get(resumeKey))[resumeKey];
    if (mode) await chrome.storage.session.remove(resumeKey);
    return mode;
}
