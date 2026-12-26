import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { Keypair, rpc } from '@stellar/stellar-sdk';
import { arg, explain, invoke, server, withRetry } from './chain.ts';
import { FILES, dataPath, type Deployment } from './config.ts';
import { decodeEvent, fromJson, toJson, type LedgerEvent } from './events.ts';
import { Ledger, type Transfer } from './ledger.ts';

const PAGE_SIZE = 200;
const INTERVAL_MS = 2_000;

/**
 * Follows the token and invoice contracts, and settles every transfer that
 * arrives at a known deposit address.
 *
 * Events are appended to a local log, since RPC nodes only keep about a week.
 * Restarting is always safe: events are de-duplicated by id, and the contract
 * itself refuses to credit a transfer twice.
 */
export class Watcher {
  readonly ledger: Ledger;
  latestLedger = 0;
  lastError: string | null = null;

  readonly #deployment: Deployment;
  readonly #operator: Keypair;
  readonly #filters: rpc.Api.EventFilter[];
  readonly #settling = new Set<string>();
  #cursor: string | undefined;
  #stopped = false;

  constructor(deployment: Deployment, operator: Keypair) {
    this.#deployment = deployment;
    this.#operator = operator;
    this.ledger = new Ledger(deployment.token);
    const toUs = arg.address(deployment.contractId).toXDR('base64');
    this.#filters = [
      { type: 'contract', contractIds: [deployment.token], topics: [['*', '*', toUs, '**']] },
      { type: 'contract', contractIds: [deployment.contractId] },
    ];
    this.#restore();
  }

  start(): void {
    const loop = async () => {
      if (this.#stopped) return;
      try {
        this.lastError = null;
        await this.tick();
      } catch (error) {
        this.lastError = explain(error).message;
        console.error('watcher:', this.lastError);
      }
      setTimeout(loop, INTERVAL_MS);
    };
    void loop();
  }

  stop(): void {
    this.#stopped = true;
  }

  /** Reads all new events, then credits what can be credited. */
  async tick(): Promise<void> {
    // Read to the end first: a direct payment's credit event may be on the
    // page after its transfer.
    while (await this.#readPage());
    for (const transfer of this.ledger.readyToSettle()) {
      try {
        await this.settle(transfer, transfer.depositId!);
      } catch (error) {
        // One refused transfer must not hold back the ones after it.
        this.lastError = explain(error).message;
        console.error('watcher:', this.lastError);
      }
    }
  }

  /** Credits a transfer to an invoice. Also used to assign unmatched ones by hand. */
  async settle(transfer: Transfer, invoiceId: bigint): Promise<void> {
    if (this.#settling.has(transfer.key)) return;
    this.#settling.add(transfer.key);
    try {
      const { hash } = await invoke(
        this.#operator, this.#deployment.contractId, 'settle',
        arg.u64(invoiceId), arg.i128(transfer.amount), arg.receipt(transfer.txHash, transfer.eventIndex),
      );
      console.log(`settled ${transfer.key} to invoice ${invoiceId} in ${hash}`);
    } catch (error) {
      // Allow a retry. If it was in fact credited, the contract will refuse it
      // and the credit event will clear it from the queue.
      this.#settling.delete(transfer.key);
      throw error;
    }
  }

  /** Returns true if there may be more to read. */
  async #readPage(): Promise<boolean> {
    const position = this.#cursor ? { cursor: this.#cursor } : { startLedger: this.#deployment.startLedger };
    const page = await withRetry(() =>
      server.getEvents({ filters: this.#filters, limit: PAGE_SIZE, ...position }),
    );
    const { contractId, token } = this.#deployment;
    const fresh = page.events
      .map((raw) => decodeEvent(raw, contractId, token))
      .filter((event) => event !== undefined)
      .filter((event) => this.ledger.apply(event));

    if (fresh.length > 0) {
      const lines = [...fresh.map((event) => toJson({ event })), toJson({ cursor: page.cursor })];
      appendFileSync(dataPath(FILES.events), lines.join('\n') + '\n');
    }
    this.#cursor = page.cursor;
    this.latestLedger = page.latestLedger;
    return page.events.length === PAGE_SIZE;
  }

  #restore(): void {
    const path = dataPath(FILES.events);
    if (!existsSync(path)) return;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line) continue;
      let entry: { event?: LedgerEvent; cursor?: string };
      try {
        entry = fromJson(line);
      } catch {
        break; // A torn last line after a crash. It is read again from the cursor.
      }
      if (entry.event) this.ledger.apply(entry.event);
      if (entry.cursor) this.#cursor = entry.cursor;
    }
  }
}
