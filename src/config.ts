import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Asset, Networks } from '@stellar/stellar-sdk';

export const ROOT = resolve(import.meta.dirname, '..');
export const DATA_DIR = resolve(process.env.DATA_DIR ?? join(ROOT, '.data'));
export const WASM_PATH = join(ROOT, 'contract', 'pigeonhole.wasm');

export const RPC_URL = process.env.RPC_URL ?? 'https://soroban-testnet.stellar.org';
/** Testnet only: setup funds accounts with Friendbot and stores keys on disk. */
export const NETWORK = Networks.TESTNET;
export const PORT = Number(process.env.PORT ?? 4173);

/** Created by `npm run setup`. */
export interface Deployment {
  contractId: string;
  /** Stellar Asset Contract of the token invoices are paid in. */
  token: string;
  symbol: string;
  /** Ledger to start reading events from. */
  startLedger: number;
}

/** Keys the server uses. The owner key is deliberately not one of them. */
export interface ServerKeys {
  operator: string;
  /** Plays the customer in the local demo. */
  customer: string;
}

export const NATIVE = { token: Asset.native().contractId(NETWORK), symbol: 'XLM' };

export const FILES = {
  deployment: 'deployment.json',
  serverKeys: 'server-keys.json',
  ownerKey: 'owner-key.json',
  events: 'events.jsonl',
} as const;

export const dataPath = (name: string) => join(DATA_DIR, name);

export function readData<T>(name: string): T | undefined {
  const path = dataPath(name);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : undefined;
}

export function requireData<T>(name: string): T {
  const value = readData<T>(name);
  if (!value) throw new Error(`${dataPath(name)} is missing. Run "npm run setup" first.`);
  return value;
}

export function writeData(name: string, value: unknown): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(dataPath(name), JSON.stringify(value, null, 2), { mode: 0o600 });
}
