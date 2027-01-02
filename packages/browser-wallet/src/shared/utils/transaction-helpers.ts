import {
    AccountTransaction,
    buildBasicAccountSigner,
    ConcordiumGRPCClient,
    getAccountTransactionHash,
    signTransaction,
    TransactionExpiry,
} from '@concordium/web-sdk';
import { DEFAULT_TRANSACTION_EXPIRY } from '@shared/constants/time';

export function getDefaultExpiry(): TransactionExpiry.Type {
    return TransactionExpiry.fromDate(new Date(Date.now() + DEFAULT_TRANSACTION_EXPIRY));
}

export async function sendTransaction(
    client: ConcordiumGRPCClient,
    transaction: AccountTransaction,
    signingKey: string,
    beforeSend?: (hash: string, expiry: Date) => Promise<void>
): Promise<string> {
    const signature = await signTransaction(transaction, buildBasicAccountSigner(signingKey));
    // A caller that must reconcile a lost response needs the hash before the node can see the transaction.
    await beforeSend?.(
        getAccountTransactionHash(transaction, signature),
        TransactionExpiry.toDate(transaction.header.expiry)
    );
    const result = await client.sendAccountTransaction(transaction, signature);

    if (!result) {
        throw new Error('transaction was rejected by the node');
    }

    return getAccountTransactionHash(transaction, signature);
}
