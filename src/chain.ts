import {
  Account,
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  encodeMuxedContractAddress,
  nativeToScVal,
  rpc,
  scValToNative,
  type Transaction,
  type xdr,
} from '@stellar/stellar-sdk';
import { NETWORK, RPC_URL } from './config.ts';

export const server = new rpc.Server(RPC_URL);

const MAX_INCLUSION_FEE = '100000';
const POLL_INTERVAL_MS = 1_000;
const POLL_ATTEMPTS = 90;

/** Messages for error codes, in order from 1. */
const CONTRACT_ERRORS = [
  // Ours, from contract/src/lib.rs.
  'That invoice does not exist.',
  'The amount must be more than zero.',
  'The reference must be 1 to 64 bytes long.',
  'That invoice is cancelled.',
  'That invoice has received money, so it can only be refunded.',
  'That transfer has already been credited or returned.',
  'That is more than the contract holds outside of invoices.',
  'That is more than the credited funds available.',
  'That is more than the invoice received.',
  // The token contract's code 10. Ours stop at 9, so the two cannot be confused.
  'This account does not have enough for that payment.',
];

export const arg = {
  address: (value: string) => new Address(value).toScVal(),
  i128: (value: bigint) => nativeToScVal(value, { type: 'i128' }),
  u64: (value: bigint) => nativeToScVal(value, { type: 'u64' }),
  string: (value: string) => nativeToScVal(value, { type: 'string' }),
  receipt: (txHash: string, eventIndex: number) =>
    nativeToScVal(
      { event_index: eventIndex, tx_hash: Buffer.from(txHash, 'hex') },
      { type: { event_index: ['symbol', 'u32'], tx_hash: ['symbol', 'bytes'] } },
    ),
};

/** The `W...` address that carries `id` on top of `contractId`. */
export const depositAddress = (contractId: string, id: bigint) =>
  encodeMuxedContractAddress(contractId, id.toString());

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Repeats a request when the connection fails. Only use this for requests that
 * are safe to repeat: reads, and sending an already signed transaction, which
 * the network accepts once.
 */
export async function withRetry<T>(request: () => Promise<T>, delays = [500, 1_500, 4_000, 8_000]): Promise<T> {
  for (const delay of delays) {
    try {
      return await request();
    } catch (error) {
      if (!isConnectionError(error)) throw error;
      await sleep(delay);
    }
  }
  return request();
}

/** True when no answer arrived at all, as opposed to an answer we dislike. */
export function isConnectionError(error: unknown): boolean {
  const { isAxiosError, response } = error as { isAxiosError?: boolean; response?: unknown };
  return isAxiosError === true && response === undefined;
}

export interface TxResult {
  hash: string;
  ledger: number;
  value: unknown;
}

/** One queue per account, because its transactions must use sequence numbers in order. */
const queues = new Map<string, Promise<unknown>>();

export function submit(signer: Keypair, operation: xdr.Operation): Promise<TxResult> {
  const account = signer.publicKey();
  const previous = queues.get(account) ?? Promise.resolve();
  const run = previous.then(() => submitNow(signer, operation));
  queues.set(account, run.catch(() => {}));
  return run;
}

async function submitNow(signer: Keypair, operation: xdr.Operation): Promise<TxResult> {
  const tx = await prepare(signer.publicKey(), operation);
  tx.sign(signer);
  return send(tx);
}

/** Builds a transaction and simulates it, so problems show up before signing. */
export async function prepare(account: string, operation: xdr.Operation, validForSeconds = 60): Promise<Transaction> {
  const source = await withRetry(() => server.getAccount(account));
  const draft = new TransactionBuilder(source, { fee: MAX_INCLUSION_FEE, networkPassphrase: NETWORK })
    .addOperation(operation)
    .setTimeout(validForSeconds)
    .build();
  try {
    return await withRetry(() => server.prepareTransaction(draft));
  } catch (error) {
    throw explain(error);
  }
}

/** Sends a signed transaction and waits until it is final. */
export async function send(tx: Transaction): Promise<TxResult> {
  const attempt = () => withRetry(() => server.sendTransaction(tx));
  let sent = await attempt();
  for (let retries = 0; sent.status === 'TRY_AGAIN_LATER' && retries < 5; retries++) {
    await sleep(2_000);
    sent = await attempt();
  }
  if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
    throw new Error(`The network rejected transaction ${sent.hash} (${sent.status}).`);
  }

  const result = await withRetry(() =>
    server.pollTransaction(sent.hash, { attempts: POLL_ATTEMPTS, sleepStrategy: () => POLL_INTERVAL_MS }),
  );
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${sent.hash} did not succeed (${result.status}).`);
  }
  return {
    hash: sent.hash,
    ledger: result.ledger,
    value: result.returnValue && scValToNative(result.returnValue),
  };
}

export function invoke(
  signer: Keypair,
  contract: string,
  method: string,
  ...args: xdr.ScVal[]
): Promise<TxResult> {
  return submit(signer, Operation.invokeContractFunction({ contract, function: method, args }));
}

/** Simulation needs a source account, but it can be any well-formed one. */
const viewer = Keypair.random().publicKey();

/** Calls a read-only method by simulation. Costs nothing and signs nothing. */
export async function view<T>(contract: string, method: string, ...args: xdr.ScVal[]): Promise<T> {
  const tx = new TransactionBuilder(new Account(viewer, '0'), { fee: '100', networkPassphrase: NETWORK })
    .addOperation(Operation.invokeContractFunction({ contract, function: method, args }))
    .setTimeout(0)
    .build();
  const simulation = await withRetry(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(simulation)) throw explain(new Error(simulation.error));
  if (!simulation.result) throw new Error(`${method} returned nothing.`);
  return scValToNative(simulation.result.retval) as T;
}

/** Turns "Error(Contract, #7)" into a sentence a person can act on. */
export function explain(error: unknown): Error {
  const text = error instanceof Error ? error.message : JSON.stringify(error);
  const code = /Error\(Contract, #(\d+)\)/.exec(text)?.[1];
  const known = code && CONTRACT_ERRORS[Number(code) - 1];
  return new Error(known || text, { cause: error });
}
