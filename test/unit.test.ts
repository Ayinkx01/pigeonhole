import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Address, StrKey, nativeToScVal, scValToNative, type rpc } from '@stellar/stellar-sdk';
import { arg, depositAddress, explain, withRetry } from '../src/chain.ts';
import { decodeEvent, fromJson, toJson, type LedgerEvent } from '../src/events.ts';
import { Ledger, invoiceStatus } from '../src/ledger.ts';
import { formatAmount, parseAmount } from '../src/money.ts';

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const US = contract(1);
const TOKEN = contract(2);
const PAYER = contract(3);

describe('money', () => {
  it('round-trips exactly', () => {
    for (const text of ['1', '0.0000001', '12.5', '999999999999.9999999']) {
      assert.equal(formatAmount(parseAmount(text)), text);
    }
  });
  it('rejects anything ambiguous', () => {
    for (const text of ['', '0', '-1', '1e3', '1,5', '.5', '1.00000001', 'abc']) {
      assert.throws(() => parseAmount(text), Error, text);
    }
  });
});

describe('deposit address', () => {
  it('carries the contract and the id, including the largest id', () => {
    for (const id of [1n, 42n, 2n ** 64n - 1n]) {
      const address = depositAddress(US, id);
      assert.match(address, /^W/);
      assert.equal(new Address(address).toString(), address);
      assert.ok(StrKey.isValidMuxedContract(address));
    }
  });
  it('detects a mistyped character', () => {
    const address = depositAddress(US, 42n);
    const typo = address.slice(0, 20) + (address[20] === 'A' ? 'B' : 'A') + address.slice(21);
    assert.equal(StrKey.isValidMuxedContract(typo), false);
  });
});

describe('contract errors', () => {
  it('become readable, and unknown ones keep their text', () => {
    assert.match(explain(new Error('HostError: Error(Contract, #6)')).message, /already been credited/);
    assert.match(explain(new Error('HostError: Error(Contract, #10)')).message, /not have enough/);
    assert.equal(explain(new Error('socket closed')).message, 'socket closed');
  });
});

describe('withRetry', () => {
  const dropped = Object.assign(new Error('fetch failed'), { isAxiosError: true });
  it('rides out dropped connections', async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      if (++calls < 3) throw dropped;
      return 'ok';
    }, [0, 0]);
    assert.deepEqual([result, calls], ['ok', 3]);
  });
  it('gives up in the end, and never repeats a real refusal', async () => {
    await assert.rejects(withRetry(() => Promise.reject(dropped), [0]), /fetch failed/);
    let calls = 0;
    await assert.rejects(withRetry(async () => { calls++; throw new Error('refused'); }, [0, 0]), /refused/);
    assert.equal(calls, 1);
  });
});

describe('decodeEvent', () => {
  const raw = (emitter: string, topic: unknown[], value: unknown) =>
    ({
      id: '0000000001-0000000003', txHash: 'ab', ledgerClosedAt: '2026-12-25T00:00:00Z',
      contractId: emitter, topic, value,
    }) as unknown as rpc.Api.EventResponse;
  const transfer = (to: string, value: unknown) =>
    raw(TOKEN, [nativeToScVal('transfer', { type: 'symbol' }), arg.address(PAYER), arg.address(to)], value);

  it('reads the deposit id from a muxed transfer', () => {
    const value = nativeToScVal(
      { amount: 5n, to_muxed_id: 42n },
      { type: { amount: ['symbol', 'i128'], to_muxed_id: ['symbol', 'u64'] } },
    );
    const event = decodeEvent(transfer(US, value), US, TOKEN);
    assert.ok(event?.type === 'transfer');
    assert.deepEqual([event.amount, event.depositId, event.eventIndex, event.from], [5n, 42n, 3, PAYER]);
  });
  it('reads a plain transfer as having no id', () => {
    const event = decodeEvent(transfer(US, arg.i128(5n)), US, TOKEN);
    assert.ok(event?.type === 'transfer');
    assert.deepEqual([event.amount, event.depositId], [5n, null]);
  });
  it('ignores other recipients and look-alike tokens', () => {
    assert.equal(decodeEvent(transfer(PAYER, arg.i128(5n)), US, TOKEN), undefined);
    const fake = { ...transfer(US, arg.i128(5n)), contractId: contract(9) } as unknown as rpc.Api.EventResponse;
    assert.equal(decodeEvent(fake, US, TOKEN), undefined);
  });
  it('encodes receipts the way the contract declares them', () => {
    const value = scValToNative(arg.receipt('ab'.repeat(32), 3));
    assert.deepEqual(Object.keys(value), ['event_index', 'tx_hash']);
    assert.equal(Buffer.from(value.tx_hash).toString('hex'), 'ab'.repeat(32));
  });
});

describe('Ledger', () => {
  let n = 0;
  const base = (txHash: string) => ({ eventId: `e${++n}`, txHash, at: '' });
  const created = (id: bigint, amount = 100n): LedgerEvent =>
    ({ ...base('create'), type: 'created', id, token: TOKEN, amount, reference: `INV-${id}` });
  const transfer = (txHash: string, amount: bigint, depositId: bigint | null, eventIndex = 0): LedgerEvent =>
    ({ ...base(txHash), type: 'transfer', eventIndex, from: PAYER, amount, depositId });
  const credited = (txHash: string, id: bigint, amount: bigint, receipt: string | null): LedgerEvent =>
    ({ ...base(txHash), type: 'credited', id, amount, receipt });
  const replay = (...events: LedgerEvent[]) => {
    const ledger = new Ledger(TOKEN);
    for (const event of events) ledger.apply(event);
    return ledger;
  };
  const status = (ledger: Ledger, id: bigint) => invoiceStatus(ledger.invoices.get(id)!);

  it('queues a deposit until the contract credits it', () => {
    const ledger = replay(created(1n), transfer('t1', 100n, 1n));
    assert.equal(ledger.readyToSettle().length, 1);
    assert.equal(status(ledger, 1n), 'open');
    ledger.apply(credited('s1', 1n, 100n, 't1:0'));
    assert.equal(ledger.readyToSettle().length, 0);
    assert.equal(status(ledger, 1n), 'paid');
  });
  it('never queues a direct payment, which is already credited', () => {
    const ledger = replay(created(1n), transfer('t1', 60n, null), credited('t1', 1n, 60n, null));
    assert.deepEqual([ledger.readyToSettle().length, ledger.unmatched().length], [0, 0]);
    assert.equal(status(ledger, 1n), 'partial');
  });
  it('keeps a stray transfer visible next to a direct payment in one transaction', () => {
    const ledger = replay(
      created(1n), transfer('t1', 60n, 7n, 0), transfer('t1', 60n, null, 1), credited('t1', 1n, 60n, null),
    );
    assert.deepEqual(ledger.unmatched().map((t) => t.key), ['t1:0']);
  });
  it('explains why a transfer needs a person', () => {
    const ledger = replay(
      created(1n), { ...base('c'), type: 'cancelled', id: 1n },
      transfer('a', 1n, null), transfer('b', 1n, 99n), transfer('d', 1n, 1n),
    );
    assert.deepEqual(
      ledger.unmatched().map((t) => ledger.problem(t)),
      ['no-id', 'unknown-invoice', 'cancelled-invoice'],
    );
  });
  it('drops a transfer from the queue once it is sent back', () => {
    const ledger = replay(created(1n), transfer('t1', 5n, null));
    assert.equal(ledger.unmatched().length, 1);
    ledger.apply({ ...base('r1'), type: 'returned', receipt: 't1:0' });
    assert.equal(ledger.unmatched().length, 0);
  });
  it('ignores repeated events', () => {
    const event = credited('s1', 1n, 100n, 't1:0');
    const ledger = replay(created(1n), transfer('t1', 100n, 1n), event);
    assert.equal(ledger.apply(event), false);
    assert.equal(ledger.invoices.get(1n)!.paid, 100n);
  });
  it('reports overpaid and refunded invoices', () => {
    const ledger = replay(created(1n), transfer('t1', 150n, 1n), credited('s1', 1n, 150n, 't1:0'));
    assert.equal(status(ledger, 1n), 'overpaid');
    ledger.apply({ ...base('r1'), type: 'refunded', id: 1n, to: PAYER, amount: 50n });
    assert.equal(status(ledger, 1n), 'paid');
    ledger.apply({ ...base('r2'), type: 'refunded', id: 1n, to: PAYER, amount: 100n });
    assert.equal(status(ledger, 1n), 'refunded');
  });
  it('survives being saved and restored', () => {
    const event = transfer('t1', 2n ** 90n, 1n);
    assert.deepEqual(fromJson(toJson({ event })).event, event);
  });
});
