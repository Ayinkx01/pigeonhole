/**
 * Talks to the payer's Varial (formerly Freighter) browser extension.
 * `freighterApi` is defined by /wallet-library.js.
 */
import { api } from './shared.js';

const TESTNET = 'Test SDF Network ; September 2015';
const DECLINED = -4;

/** Wallet calls report problems in an `error` field instead of throwing. */
function unwrap(result) {
  if (!result.error) return result;
  throw new Error(result.error.code === DECLINED
    ? 'You declined the request in your wallet.'
    : `Wallet: ${result.error.message}`);
}

export async function hasWallet() {
  const { isConnected } = await freighterApi.isConnected();
  return Boolean(isConnected);
}

async function requireTestnet() {
  const { networkPassphrase } = unwrap(await freighterApi.getNetwork());
  if (networkPassphrase !== TESTNET) throw new Error('Switch your wallet to Test Net, then try again.');
}

/** Asks the wallet for permission and returns the account address. */
export async function connect() {
  const { address } = unwrap(await freighterApi.requestAccess());
  if (!address) throw new Error('Your wallet did not share an account.');
  await requireTestnet();
  return address;
}

/** Returns the transaction hash once the payment is on the ledger. */
export async function payWithWallet({ from, invoiceId, amount, how, onStep }) {
  await requireTestnet();
  onStep('Preparing…');
  const { xdr, networkPassphrase } = await api('/api/wallet/prepare', { from, invoiceId, amount, how });
  onStep('Approve it in your wallet…');
  const { signedTxXdr, signerAddress } = unwrap(
    await freighterApi.signTransaction(xdr, { networkPassphrase, address: from }),
  );
  if (signerAddress && signerAddress !== from) {
    throw new Error('Your wallet switched to another account. Connect again.');
  }
  onStep('Sending…');
  return (await api('/api/wallet/submit', { xdr: signedTxXdr })).txHash;
}
