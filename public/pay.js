import { $, STATUS, api, busy, el, poll, refundNote, short, toast, txLink } from './shared.js';
import { connect, hasWallet, payWithWallet } from './wallet.js';

const id = location.pathname.split('/').pop();
const PAYABLE = new Set(['open', 'partial']);
let drawnOnce = false;
let account = null;

function row(transfer, symbol) {
  return el('li', {},
    el('b', { className: 'sum', textContent: `${transfer.amount} ${symbol}` }),
    el('span', {}, 'from ', el('code', { textContent: short(transfer.from) })),
    el('span', { textContent: transfer.creditedTo ? 'Credited' : transfer.returnTx ? 'Sent back' : 'Received, crediting…' }),
    txLink(transfer.txHash, 'Payment'));
}

function describe(invoice) {
  if (invoice.transfers.some((t) => t.pending && !t.problem)) return 'Payment received. Crediting it now…';
  if (invoice.status === 'open') return STATUS.open;
  return `${STATUS[invoice.status]}${refundNote(invoice, invoice.symbol)}. ${invoice.paid} ${invoice.symbol} received.`;
}

async function refresh() {
  const invoice = await api(`/api/invoices/${id}`);
  $('#title').textContent = `${invoice.reference}: ${invoice.amount} ${invoice.symbol}`;
  $('#status').textContent = describe(invoice);
  $('#status').className = `status-line ${invoice.status}`;
  $('#cancel').hidden = invoice.status !== 'open';
  const payable = PAYABLE.has(invoice.status);
  $('#address-panel').hidden = !payable;
  $('#wallet').hidden = !payable;
  $('#demo').hidden = !payable;
  $('#transfers').replaceChildren(...invoice.transfers.map((t) => row(t, invoice.symbol)));
  $('#no-transfers').hidden = invoice.transfers.length > 0;
  if (drawnOnce) return;
  drawnOnce = true;
  $('#address').textContent = invoice.depositAddress;
  $('#qr').src = `/qr/${id}.svg`;
  // On a partly paid invoice, suggest only what is still owed.
  const amount = invoice.remaining === '0' ? invoice.amount : invoice.remaining;
  $('#demo').elements.amount.value = amount;
  $('#wallet').elements.amount.value = amount;
}

$('#copy').onclick = async () => {
  await navigator.clipboard.writeText($('#address').textContent);
  toast('Address copied.');
};

$('#cancel').onclick = (event) => busy(event.target, 'Cancelling…', async () => {
  await api(`/api/invoices/${id}/cancel`, {});
  toast('Invoice cancelled.');
});

$('#connect').onclick = (event) => busy(event.target, 'Connecting…', async () => {
  if (!(await hasWallet())) {
    $('#wallet-note').replaceChildren('No wallet found. Install ',
      el('a', { href: 'https://varialwallet.com', target: '_blank', rel: 'noopener', textContent: 'Varial' }),
      ' in this browser, switch it to Test Net, then reload this page.');
    return;
  }
  account = await connect();
  $('#wallet-note').replaceChildren('Connected as ', el('code', { textContent: short(account), title: account }));
  $('#connect').hidden = true;
  $('#wallet-pay').hidden = false;
});

$('#wallet').onsubmit = (event) => {
  event.preventDefault();
  if (!account) return;
  const button = event.submitter;
  busy(button, 'Preparing…', async () => {
    const txHash = await payWithWallet({
      from: account,
      invoiceId: id,
      amount: event.target.elements.amount.value,
      how: button.value,
      onStep: (text) => (button.textContent = text),
    });
    toast(`Payment ${txHash.slice(0, 8)}… is on the ledger.`);
  });
};

$('#demo').onsubmit = (event) => {
  event.preventDefault();
  const amount = event.target.elements.amount.value;
  const how = event.submitter.value;
  busy(event.submitter, 'Sending…', async () => {
    await api('/api/demo/pay', { invoiceId: id, amount, how });
    toast(how === 'no-id' ? 'Sent without an ID. Look on the dashboard.' : 'Payment sent.');
  });
};

poll(refresh);
