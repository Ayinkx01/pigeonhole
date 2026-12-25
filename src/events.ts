import { scValToNative, type rpc } from '@stellar/stellar-sdk';

/** Position of a `transfer` event: the transaction plus its index inside it. */
export const receiptKey = (txHash: string, eventIndex: number) => `${txHash}:${eventIndex}`;

const decodeReceipt = (receipt: { tx_hash: Uint8Array; event_index: number }) =>
  receiptKey(Buffer.from(receipt.tx_hash).toString('hex'), receipt.event_index);

interface Base {
  /** RPC event id. Unique, and sorts in ledger order. */
  eventId: string;
  txHash: string;
  at: string;
}

export type LedgerEvent = Base &
  (
    | { type: 'transfer'; eventIndex: number; from: string; amount: bigint; depositId: bigint | null }
    | { type: 'created'; id: bigint; token: string; amount: bigint; reference: string }
    | { type: 'cancelled'; id: bigint }
    | { type: 'credited'; id: bigint; amount: bigint; receipt: string | null }
    | { type: 'refunded'; id: bigint; to: string; amount: bigint }
    | { type: 'withdrawn'; token: string; to: string; amount: bigint }
    | { type: 'returned'; receipt: string }
  );

/**
 * Decodes a raw event, or returns undefined for events we do not use.
 * `token` and `contractId` say which contract is allowed to emit what.
 */
export function decodeEvent(
  raw: rpc.Api.EventResponse,
  contractId: string,
  token: string,
): LedgerEvent | undefined {
  const [name, ...topics] = raw.topic.map((t) => scValToNative(t));
  const data = scValToNative(raw.value);
  const base = { eventId: raw.id, txHash: raw.txHash, at: raw.ledgerClosedAt };
  const emitter = String(raw.contractId);

  if (emitter === token) {
    if (name !== 'transfer' || topics[1] !== contractId) return undefined;
    // The value is a bare i128 when there is no id, and a map when there is one.
    const plain = typeof data === 'bigint';
    const muxedId = plain ? undefined : data.to_muxed_id;
    return {
      ...base,
      type: 'transfer',
      eventIndex: Number(raw.id.split('-')[1]),
      from: topics[0],
      amount: plain ? data : data.amount,
      depositId: typeof muxedId === 'bigint' ? muxedId : null,
    };
  }
  if (emitter !== contractId) return undefined;

  switch (name) {
    case 'invoice_created':
      return { ...base, type: 'created', id: topics[0], ...data };
    case 'invoice_cancelled':
      return { ...base, type: 'cancelled', id: topics[0] };
    case 'invoice_credited':
      return {
        ...base,
        type: 'credited',
        id: topics[0],
        amount: data.amount,
        receipt: data.receipt ? decodeReceipt(data.receipt) : null,
      };
    case 'refunded':
      return { ...base, type: 'refunded', id: topics[0], ...data };
    case 'withdrawn':
      return { ...base, type: 'withdrawn', token: topics[0], ...data };
    case 'transfer_returned':
      return { ...base, type: 'returned', receipt: decodeReceipt(data.receipt) };
    default:
      return undefined;
  }
}

/** JSON that survives a round trip with bigint fields. */
export const toJson = (value: unknown) =>
  JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? { $int: v.toString() } : v));
export const fromJson = (text: string) =>
  JSON.parse(text, (_, v) => (v && typeof v === 'object' && '$int' in v ? BigInt(v.$int) : v));
