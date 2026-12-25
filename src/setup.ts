/** Creates testnet accounts and deploys a contract of your own. Safe to re-run. */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Address, Keypair, Operation, hash } from '@stellar/stellar-sdk';
import { arg, isConnectionError, server, submit, withRetry } from './chain.ts';
import { FILES, NATIVE, WASM_PATH, readData, writeData, type Deployment, type ServerKeys } from './config.ts';

/** Loads saved keys, or creates and saves them before any money is involved. */
function keysFor<T extends object>(file: string, create: () => T): T {
  const saved = readData<T>(file);
  if (saved) return saved;
  const created = create();
  writeData(file, created);
  return created;
}

/** False if the lookup was answered with an error, such as "not found". */
const found = (lookup: Promise<unknown>): Promise<boolean> =>
  lookup.then(() => true, (error) => {
    if (isConnectionError(error)) throw error;
    return false;
  });

async function fund(secret: string): Promise<Keypair> {
  const keypair = Keypair.fromSecret(secret);
  // Check again on every attempt: funding may have worked even if the reply was lost.
  await withRetry(async () => {
    if (!(await found(server.getAccount(keypair.publicKey())))) await server.fundAddress(keypair.publicKey());
  });
  return keypair;
}

async function setup(): Promise<void> {
  const existing = readData<Deployment>(FILES.deployment);
  if (existing) {
    console.log(`Using contract ${existing.contractId}`);
    return;
  }
  const secret = () => Keypair.random().secret();
  const ownerKey = keysFor(FILES.ownerKey, () => ({ owner: secret() }));
  const serverKeys = keysFor<ServerKeys>(FILES.serverKeys, () => ({ operator: secret(), customer: secret() }));

  console.log('Funding three testnet accounts...');
  const [owner, operator] = await Promise.all(
    [ownerKey.owner, serverKeys.operator, serverKeys.customer].map(fund),
  );

  const wasm = readFileSync(WASM_PATH);
  const wasmHash = hash(wasm);
  const uploaded = await withRetry(() => found(server.getContractWasmByHash(wasmHash)));
  if (!uploaded) {
    console.log('Uploading contract code...');
    await submit(owner!, Operation.uploadContractWasm({ wasm }));
  }

  console.log('Deploying your contract...');
  const { value, ledger } = await submit(
    owner!,
    Operation.createCustomContract({
      address: new Address(owner!.publicKey()),
      wasmHash,
      salt: randomBytes(32),
      constructorArgs: [arg.address(owner!.publicKey()), arg.address(operator!.publicKey())],
    }),
  );
  const deployment: Deployment = { contractId: value as string, ...NATIVE, startLedger: ledger };
  writeData(FILES.deployment, deployment);
  console.log(`Deployed ${deployment.contractId}`);
}

setup().catch((error: Error) => {
  console.error(`Setup failed: ${error.message}\nIt is safe to run it again.`);
  process.exitCode = 1;
});
