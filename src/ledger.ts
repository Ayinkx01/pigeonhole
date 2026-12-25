import { receiptKey, type LedgerEvent } from './events.ts';

export type InvoiceStatus = 'open' | 'partial' | 'paid' | 'overpaid' | 'refunded' | 'cancelled';

export interface Invoice {
  id: bigint;
  token: string;
  amount: bigint;
  reference: string;
  paid: bigint;
  refunded: bigint;
  cancelled: boolean;
  createdAt: string;
  createdTx: string;
}

export interface Transfer {
  key: string;
  txHash: string;
  eventIndex: number;
  from: string;
  amount: bigint;
  depositId: bigint | null;
  at: string;
  /** Invoice this was credited to, once the contract says so. */
  creditedTo: bigint | null;
  /** Transaction that credited it. Same as `txHash` for direct payments. */
  creditTx: string | null;
  /** Transaction that sent this back to the payer. */
  returnTx: string | null;
}

/** Why a transfer cannot be credited automatically. */
export type Problem = 'no-id' | 'unknown-invoice' | 'cancelled-invoice' | 'other-token';

/**
 * The state of all invoices, computed only from events on the ledger. Anyone
 * can replay the same events and must reach the same result.
 */
export class Ledger {
  readonly token: string;
  readonly invoices = new Map<bigint, Invoice>();
  readonly transfers = new Map<string, Transfer>();
  readonly #seen = new Set<string>();

  constructor(token: string) {
    this.token = token;
  }

  /** Applies one event. Returns false if it was already applied. */
  apply(event: LedgerEvent): boolean {
    if (this.#seen.has(event.eventId)) return false;
    this.#seen.add(event.eventId);

    switch (event.type) {
      case 'created': {
        const { id, token, amount, reference, at, txHash } = event;
        this.invoices.set(id, {
          id, token, amount, reference,
          paid: 0n, refunded: 0n, cancelled: false,
          createdAt: at, createdTx: txHash,
        });
        break;
      }
      case 'cancelled':
        this.#update(event.id, (invoice) => (invoice.cancelled = true));
        break;
      case 'refunded':
        this.#update(event.id, (invoice) => (invoice.refunded += event.amount));
        break;
      case 'transfer': {
        const { txHash, eventIndex, from, amount, depositId, at } = event;
        const key = receiptKey(txHash, eventIndex);
        this.transfers.set(key, {
          key, txHash, eventIndex, from, amount, depositId, at,
          creditedTo: null, creditTx: null, returnTx: null,
        });
        break;
      }
      case 'returned': {
        const transfer = this.transfers.get(event.receipt);
        if (transfer) transfer.returnTx = event.txHash;
        break;
      }
      case 'credited': {
        this.#update(event.id, (invoice) => (invoice.paid += event.amount));
        const transfer = event.receipt
          ? this.transfers.get(event.receipt)
          : this.#directTransfer(event.txHash, event.amount);
        if (transfer) {
          transfer.creditedTo = event.id;
          transfer.creditTx = event.txHash;
        }
        break;
      }
    }
    return true;
  }

  /** Why this uncredited transfer needs a person, or null if it can be credited. */
  problem(transfer: Transfer): Problem | null {
    if (transfer.depositId === null) return 'no-id';
    const invoice = this.invoices.get(transfer.depositId);
    if (!invoice) return 'unknown-invoice';
    if (invoice.cancelled) return 'cancelled-invoice';
    if (invoice.token !== this.token) return 'other-token';
    return null;
  }

  /** True until the transfer is credited or sent back. */
  isPending(transfer: Transfer): boolean {
    return transfer.creditedTo === null && transfer.returnTx === null;
  }

  /** Transfers that carry a valid invoice id and still need to be credited. */
  readyToSettle(): Transfer[] {
    return this.#pending().filter((t) => this.problem(t) === null);
  }

  /** Transfers that a person has to assign or return. */
  unmatched(): Transfer[] {
    return this.#pending().filter((t) => this.problem(t) !== null);
  }

  #pending(): Transfer[] {
    return [...this.transfers.values()].filter((t) => this.isPending(t));
  }

  #update(id: bigint, change: (invoice: Invoice) => void): void {
    const invoice = this.invoices.get(id);
    if (invoice) change(invoice);
  }

  /**
   * `pay()` emits its transfer without a deposit id, then credits it in the
   * same transaction. Pair them so the transfer is not treated as unmatched.
   */
  #directTransfer(txHash: string, amount: bigint): Transfer | undefined {
    return this.#pending().find(
      (t) => t.txHash === txHash && t.amount === amount && t.depositId === null,
    );
  }
}

/** What the invoice holds after refunds. */
export const netPaid = (invoice: Invoice) => invoice.paid - invoice.refunded;

export function invoiceStatus(invoice: Invoice): InvoiceStatus {
  if (invoice.cancelled) return 'cancelled';
  if (invoice.paid === 0n) return 'open';
  const net = netPaid(invoice);
  if (net === 0n) return 'refunded';
  if (net < invoice.amount) return 'partial';
  return net === invoice.amount ? 'paid' : 'overpaid';
}
