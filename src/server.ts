import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import QRCode from 'qrcode';
import { arg, depositAddress, invoke, submit, view } from './chain.ts';
import { FILES, PORT, ROOT, requireData, type Deployment, type ServerKeys } from './config.ts';
import { invoiceStatus, netPaid, type Invoice, type Transfer } from './ledger.ts';
import { formatAmount, parseAmount } from './money.ts';
import { WalletPayments, isPayMethod, paymentOperation } from './payments.ts';
import { Watcher } from './watcher.ts';

const deployment = requireData<Deployment>(FILES.deployment);
const keys = requireData<ServerKeys>(FILES.serverKeys);
const operator = Keypair.fromSecret(keys.operator);
const customer = Keypair.fromSecret(keys.customer);
const watcher = new Watcher(deployment, operator);
const { ledger } = watcher;
const wallets = new WalletPayments();

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const presentInvoice = (invoice: Invoice) => ({
  id: invoice.id.toString(),
  reference: invoice.reference,
  amount: formatAmount(invoice.amount),
  /** After refunds. */
  paid: formatAmount(netPaid(invoice)),
  /** What is still owed; zero once the invoice is covered. */
  remaining: formatAmount(netPaid(invoice) >= invoice.amount ? 0n : invoice.amount - netPaid(invoice)),
  refunded: formatAmount(invoice.refunded),
  status: invoiceStatus(invoice),
  depositAddress: depositAddress(deployment.contractId, invoice.id),
  createdAt: invoice.createdAt,
  createdTx: invoice.createdTx,
});

const presentTransfer = (transfer: Transfer) => ({
  key: transfer.key,
  txHash: transfer.txHash,
  from: transfer.from,
  amount: formatAmount(transfer.amount),
  depositId: transfer.depositId?.toString() ?? null,
  at: transfer.at,
  creditedTo: transfer.creditedTo?.toString() ?? null,
  creditTx: transfer.creditTx,
  returnTx: transfer.returnTx,
  pending: ledger.isPending(transfer),
  problem: ledger.isPending(transfer) ? ledger.problem(transfer) : null,
});

function findInvoice(id: string | undefined): Invoice {
  const invoice = /^\d{1,20}$/.test(id ?? '') ? ledger.invoices.get(BigInt(id!)) : undefined;
  if (!invoice) throw new HttpError(404, 'That invoice does not exist.');
  return invoice;
}

function textField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `"${name}" is required.`);
  return value.trim();
}

function amountField(body: Record<string, unknown>): bigint {
  try {
    return parseAmount(textField(body, 'amount'));
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }
}

function paymentFrom(from: string, body: Record<string, unknown>) {
  const invoice = findInvoice(textField(body, 'invoiceId'));
  const how = textField(body, 'how');
  if (!isPayMethod(how)) throw new HttpError(400, 'Unknown way to pay.');
  return paymentOperation(deployment, how, from, invoice.id, amountField(body));
}

type Handler = (params: string[], body: Record<string, unknown>) => Promise<unknown>;

const routes: [method: string, path: RegExp, handler: Handler][] = [
  ['GET', /^\/api\/state$/, async () => {
    const token = arg.address(deployment.token);
    const [credited, unallocated] = await Promise.all([
      view<bigint>(deployment.contractId, 'credited', token),
      view<bigint>(deployment.contractId, 'unallocated', token),
    ]);
    return {
      contractId: deployment.contractId,
      symbol: deployment.symbol,
      balances: { credited: formatAmount(credited), unallocated: formatAmount(unallocated) },
      invoices: [...ledger.invoices.values()].map(presentInvoice).reverse(),
      transfers: [...ledger.transfers.values()].map(presentTransfer).reverse(),
      watcher: { latestLedger: watcher.latestLedger, error: watcher.lastError },
    };
  }],

  ['GET', /^\/api\/invoices\/(\d+)$/, async ([id]) => ({
    ...presentInvoice(findInvoice(id)),
    symbol: deployment.symbol,
    contractId: deployment.contractId,
    transfers: [...ledger.transfers.values()]
      .filter((t) => (t.creditedTo ?? t.depositId)?.toString() === id)
      .map(presentTransfer),
  })],

  ['POST', /^\/api\/invoices$/, async (_, body) => {
    const reference = textField(body, 'reference');
    const amount = amountField(body);
    const { value, hash } = await invoke(
      operator, deployment.contractId, 'create_invoice',
      arg.address(deployment.token), arg.i128(amount), arg.string(reference),
    );
    return { id: String(value), txHash: hash };
  }],

  ['POST', /^\/api\/invoices\/(\d+)\/cancel$/, async ([id]) => {
    const { hash } = await invoke(operator, deployment.contractId, 'cancel_invoice', arg.u64(findInvoice(id).id));
    return { txHash: hash };
  }],

  // Credits a transfer that arrived without a usable id.
  ['POST', /^\/api\/assign$/, async (_, body) => {
    const transfer = ledger.transfers.get(textField(body, 'key'));
    if (!transfer || !ledger.isPending(transfer)) throw new HttpError(404, 'That transfer is not waiting to be assigned.');
    await watcher.settle(transfer, findInvoice(textField(body, 'invoiceId')).id);
    return {};
  }],

  // Two steps around the payer's own wallet, which signs in between.
  ['POST', /^\/api\/wallet\/prepare$/, async (_, body) => {
    const from = textField(body, 'from');
    try {
      return await wallets.prepare(from, paymentFrom(from, body));
    } catch (error) {
      const { message } = error as Error;
      throw new HttpError(400, /account not found/i.test(message)
        ? 'This account does not exist on testnet yet. Fund it with test XLM first.'
        : message);
    }
  }],
  ['POST', /^\/api\/wallet\/submit$/, async (_, body) => {
    const { hash } = await wallets.submit(textField(body, 'xdr'));
    return { txHash: hash };
  }],

  // The demo customer. It pays the same way, with a key this server holds.
  ['POST', /^\/api\/demo\/pay$/, async (_, body) => {
    const { hash } = await submit(customer, paymentFrom(customer.publicKey(), body));
    return { txHash: hash };
  }],
];

const PAGES: Record<string, string> = { '/': 'index.html', '/index.html': 'index.html' };
const ASSETS = new Set(['app.js', 'pay.js', 'shared.js', 'style.css', 'wallet.js']);
/** The wallet's own library, served from the installed package. */
const WALLET_LIBRARY = join(ROOT, 'node_modules', '@stellar', 'freighter-api', 'build', 'index.min.js');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  // Browsers cannot send this content type across origins without a preflight,
  // which this server never answers. That blocks cross-site requests.
  if (request.headers['content-type'] !== 'application/json') throw new HttpError(415, 'Send JSON.');
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 50_000) throw new HttpError(413, 'That request is too large.');
  }
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // Handled below.
  }
  throw new HttpError(400, 'Send a JSON object.');
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  // Rejecting other host names stops DNS rebinding from reaching this server.
  const host = request.headers.host?.replace(/:\d+$/, '');
  if (host !== 'localhost' && host !== '127.0.0.1') throw new HttpError(403, 'Open this on localhost.');

  const { pathname } = new URL(request.url ?? '/', 'http://localhost');
  const send = (type: string, content: string | Buffer) =>
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(content);

  for (const [method, pattern, handler] of routes) {
    const match = pattern.exec(pathname);
    if (!match || request.method !== method) continue;
    const body = method === 'POST' ? await readBody(request) : {};
    send('application/json', JSON.stringify(await handler(match.slice(1), body)));
    return;
  }
  if (request.method !== 'GET') throw new HttpError(404, 'Not found.');

  const qr = /^\/qr\/(\d+)\.svg$/.exec(pathname);
  if (qr) {
    const address = depositAddress(deployment.contractId, findInvoice(qr[1]).id);
    send('image/svg+xml', await QRCode.toString(address, { type: 'svg', margin: 1 }));
    return;
  }
  if (pathname === '/wallet-library.js') {
    send(TYPES['.js']!, await readFile(WALLET_LIBRARY));
    return;
  }
  const asset = pathname.slice(1);
  const file = PAGES[pathname] ?? (/^\/pay\/\d+$/.test(pathname) ? 'pay.html' : ASSETS.has(asset) ? asset : undefined);
  if (!file) throw new HttpError(404, 'Not found.');
  send(TYPES[extname(file)]!, await readFile(join(ROOT, 'public', file)));
}

const http = createServer((request, response) => {
  handle(request, response).catch((error: Error) => {
    const status = error instanceof HttpError ? error.status : 502;
    if (status === 502) console.error(`${request.method} ${request.url}:`, error.message);
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: error.message }));
  });
});

http.listen(PORT, '127.0.0.1', () => {
  watcher.start();
  console.log(`\nPigeonhole is running at http://localhost:${PORT}`);
  console.log(`Contract: https://stellar.expert/explorer/testnet/contract/${deployment.contractId}\n`);
});
