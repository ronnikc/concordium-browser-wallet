// The few functions of node:crypto that the payment policy of the agent wallet uses, for the browser.
import { Buffer } from 'buffer/';
import { sha256 } from '@noble/hashes/sha256';

export const createHash = (algorithm: string) => {
    if (algorithm !== 'sha256') throw new Error('Unsupported');
    const hash = sha256.create();
    const chain = {
        update: (data: string | Uint8Array) => {
            hash.update(data);
            return chain;
        },
        digest: () => Buffer.from(hash.digest()),
    };
    return chain;
};
export const randomBytes = (size: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(size)));
export const randomUUID = () => crypto.randomUUID();
export function timingSafeEqual(a: Uint8Array, b: Uint8Array) {
    if (a.length !== b.length) throw new RangeError('Different lengths');
    // eslint-disable-next-line no-bitwise
    return a.reduce((found, byte, i) => found | (byte ^ b[i]), 0) === 0;
}
