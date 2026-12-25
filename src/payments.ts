import { Operation, StrKey, Transaction, type xdr } from '@stellar/stellar-sdk';
import { arg, depositAddress, prepare, send, type TxResult } from './chain.ts';
import { NETWORK, type Deployment } from './config.ts';

/**
 * How a payer can pay:
 * - `address`: a plain token transfer to the invoice's `W...` address
 * - `contract`: a call to `pay()`, for wallets that cannot send to `W...`
 * - `no-id`: a transfer to the bare contract, to show what a mistake looks like
 */
export type PayMethod = 'address' | 'contract' | 'no-id';

export const isPayMethod = (value: string): value is PayMethod =>
  value === 'address' || value === 'contract' || value === 'no-id';

export function paymentOperation(
  { contractId, token }: Deployment,
  how: PayMethod,
  from: string,
  invoiceId: bigint,
  amount: bigint,
): xdr.Operation {
  if (!StrKey.isValidEd25519PublicKey(from)) throw new Error('That is not a Stellar account address.');
  const payer = arg.address(from);
  if (how === 'contract') {
    const args = [payer, arg.u64(invoiceId), arg.i128(amount)];
    return Operation.invokeContractFunction({ contract: contractId, function: 'pay', args });
  }
  const to = how === 'address' ? depositAddress(contractId, invoiceId) : contractId;
  const args = [payer, arg.address(to), arg.i128(amount)];
  return Operation.invokeContractFunction({ contract: token, function: 'transfer', args });
}

const hashOf = (tx: Transaction) => Buffer.from(tx.hash()).toString('hex');

/** Long enough to read and approve the payment in a wallet. */
const APPROVAL_SECONDS = 300;

/**
 * Payments signed by an outside wallet. The key never leaves the wallet: we
 * hand out an unsigned transaction and accept only that same one back.
 */
export class WalletPayments {
  readonly #waiting = new Map<string, number>();

  async prepare(from: string, operation: xdr.Operation): Promise<{ xdr: string; networkPassphrase: string }> {
    const tx = await prepare(from, operation, APPROVAL_SECONDS);
    this.#forgetExpired();
    this.#waiting.set(hashOf(tx), Date.now() + APPROVAL_SECONDS * 1_000);
    return { xdr: tx.toXDR(), networkPassphrase: NETWORK };
  }

  async submit(signedXdr: string): Promise<TxResult> {
    let tx: Transaction;
    try {
      tx = new Transaction(signedXdr, NETWORK);
    } catch {
      throw new Error('The wallet returned something that is not a transaction.');
    }
    this.#forgetExpired();
    // The hash covers everything except signatures, so any change is caught.
    if (!this.#waiting.has(hashOf(tx))) {
      throw new Error('That payment has expired or was changed. Start it again.');
    }
    if (tx.signatures.length === 0) throw new Error('The wallet did not sign the payment.');
    return send(tx);
  }

  #forgetExpired(): void {
    for (const [hash, expires] of this.#waiting) {
      if (expires < Date.now()) this.#waiting.delete(hash);
    }
  }
}
