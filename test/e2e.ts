/**
 * Runs the real system on testnet: the deployed contract, real transfers, and
 * the watcher. Needs `npm run setup` first, and the app must not be running,
 * since both would submit with the same operator account.
 */
import assert from 'node:assert/strict';
import { Keypair, Transaction } from '@stellar/stellar-sdk';
import { arg, depositAddress, invoke, view } from '../src/chain.ts';
import { FILES, requireData, type Deployment, type ServerKeys } from '../src/config.ts';
import { WalletPayments, paymentOperation } from '../src/payments.ts';
import { invoiceStatus } from '../src/ledger.ts';
import { Watcher } from '../src/watcher.ts';

const deployment = requireData<Deployment>(FILES.deployment);
const { contractId, token } = deployment;
const keys = requireData<ServerKeys>(FILES.serverKeys);
const operator = Keypair.fromSecret(keys.operator);
const customer = Keypair.fromSecret(keys.customer);
const owner = Keypair.fromSecret(requireData<{ owner: string }>(FILES.ownerKey).owner);
const watcher = new Watcher(deployment, operator);
const { ledger } = watcher;

const XLM = 10_000_000n;
const from = arg.address(customer.publicKey());
const started = Date.now();
const step = (name: string, hash?: string) =>
  console.log(`${((Date.now() - started) / 1000).toFixed(0).padStart(4)}s  ${name}${hash ? `  ${hash}` : ''}`);

async function until(what: string, done: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 90_000; Date.now() < deadline; ) {
    await watcher.tick();
    if (done()) return step(what);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Timed out waiting: ${what}`);
}

async function createInvoice(reference: string, amount: bigint): Promise<bigint> {
  const { value, hash } = await invoke(
    operator, contractId, 'create_invoice', arg.address(token), arg.i128(amount), arg.string(reference),
  );
  step(`create ${reference} as invoice ${value}`, hash);
  return value as bigint;
}

const send = (to: string, amount: bigint) =>
  invoke(customer, token, 'transfer', from, arg.address(to), arg.i128(amount));
const status = (id: bigint) => {
  const invoice = ledger.invoices.get(id);
  return invoice && invoiceStatus(invoice);
};
const unallocated = () => view<bigint>(contractId, 'unallocated', arg.address(token));

const byAddress = await createInvoice('E2E-ADDRESS', 25n * XLM);
const byContract = await createInvoice('E2E-CONTRACT', 10n * XLM);

const deposit = await send(depositAddress(contractId, byAddress), 25n * XLM);
step('plain transfer to the W address', deposit.hash);
await until('watcher credited it', () => status(byAddress) === 'paid');

const transfer = [...ledger.transfers.values()].find((t) => t.txHash === deposit.hash)!;
step('settlement', transfer.creditTx!);
await assert.rejects(
  invoke(
    operator, contractId, 'settle',
    arg.u64(byAddress), arg.i128(25n * XLM), arg.receipt(transfer.txHash, transfer.eventIndex),
  ),
  /already been credited/,
);
step('contract refused to credit the same transfer twice');

const before = await unallocated();
const [direct, refund] = await Promise.all([
  invoke(customer, contractId, 'pay', from, arg.u64(byContract), arg.i128(10n * XLM)),
  invoke(owner, contractId, 'refund', arg.u64(byAddress), from, arg.i128(5n * XLM)),
]);
step('direct payment', direct.hash);
step('refund by the owner', refund.hash);
await until('direct payment credited', () => status(byContract) === 'paid' && status(byAddress) === 'partial');
assert.equal(await unallocated(), before, 'direct payments must not leave unallocated funds');

const [[lost, stray], withdrawal] = await Promise.all([
  Promise.all([send(contractId, 3n * XLM), send(contractId, 2n * XLM)]),
  invoke(owner, contractId, 'withdraw', arg.address(token), arg.address(owner.publicKey()), arg.i128(XLM)),
]);
step('withdrawal by the owner', withdrawal.hash);
step('transfer with no id', lost.hash);
const isLost = () => ledger.unmatched().find((t) => t.txHash === lost.hash);
await until('it is held for a person to assign', () => isLost() !== undefined);
await watcher.settle(isLost()!, byAddress);
await until('assigned by hand', () => isLost() === undefined);

const isStray = () => ledger.unmatched().find((t) => t.txHash === stray.hash);
await until('second transfer with no id seen', () => isStray() !== undefined);
const receipt = arg.receipt(stray.hash, isStray()!.eventIndex);
const returned = await invoke(owner, contractId, 'return_transfer', arg.address(token), from, arg.i128(2n * XLM), receipt);
step('sent back by the owner', returned.hash);
await until('return recorded', () => isStray() === undefined);
assert.equal(await unallocated(), before);

// The wallet flow, with the customer's key standing in for the wallet.
const wallets = new WalletPayments();
const byWallet = await createInvoice('E2E-WALLET', 6n * XLM);
const viaWallet = (amount: bigint) =>
  wallets.prepare(customer.publicKey(), paymentOperation(deployment, 'address', customer.publicKey(), byWallet, amount));
const unsigned = await viaWallet(6n * XLM);
await assert.rejects(wallets.submit(unsigned.xdr), /did not sign/);
const approved = new Transaction(unsigned.xdr, unsigned.networkPassphrase);
approved.sign(customer);
await assert.rejects(new WalletPayments().submit(approved.toXDR()), /expired or was changed/);
const paid = await wallets.submit(approved.toXDR());
step('payment prepared here and signed by a wallet', paid.hash);
await until('wallet payment credited', () => status(byWallet) === 'paid');

const onChain = await view<{ paid: bigint; refunded: bigint }>(contractId, 'invoice', arg.u64(byAddress));
const local = ledger.invoices.get(byAddress)!;
assert.deepEqual([onChain.paid, onChain.refunded], [local.paid, local.refunded]);
step('replayed events match the contract. All checks passed.');
