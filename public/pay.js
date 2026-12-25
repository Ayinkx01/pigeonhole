import { $, STATUS, api, busy, el, poll, refundNote, short, toast, txLink } from './shared.js';

const id = location.pathname.split('/').pop();
let drawnOnce = false;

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
  $('#transfers').replaceChildren(...invoice.transfers.map((t) => row(t, invoice.symbol)));
  $('#no-transfers').hidden = invoice.transfers.length > 0;
  if (drawnOnce) return;
  drawnOnce = true;
  $('#address').textContent = invoice.depositAddress;
  $('#qr').src = `/qr/${id}.svg`;
  $('#demo').elements.amount.value = invoice.amount;
}

$('#copy').onclick = async () => {
  await navigator.clipboard.writeText($('#address').textContent);
  toast('Address copied.');
};

$('#cancel').onclick = (event) => busy(event.target, 'Cancelling…', async () => {
  await api(`/api/invoices/${id}/cancel`, {});
  toast('Invoice cancelled.');
});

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
