import { $, STATUS, api, busy, el, poll, refundNote, short, toast, txLink } from './shared.js';

const PROBLEMS = {
  'no-id': 'Sent without an invoice ID',
  'unknown-invoice': 'The ID matches no invoice',
  'cancelled-invoice': 'The invoice is cancelled',
  'other-token': 'The invoice uses a different token',
};

let symbol = '';
let lastDrawn = '';

function hole(invoice) {
  const filled = Math.min(1, Number(invoice.paid) / Number(invoice.amount));
  const box = el('a', { className: `hole ${invoice.status}`, href: `/pay/${invoice.id}` },
    el('span', { className: 'slot' }, el('span', { className: 'fill' })),
    el('span', { className: 'ref', textContent: invoice.reference }),
    el('span', { className: 'amount', textContent: `${invoice.paid} of ${invoice.amount} ${symbol}` }),
    el('span', { className: 'status', textContent: STATUS[invoice.status] + refundNote(invoice, symbol) }),
    el('code', { textContent: short(invoice.depositAddress) }),
  );
  box.style.setProperty('--filled', filled);
  return box;
}

function transferRow(transfer, invoices) {
  const invoice = invoices.find((i) => i.id === (transfer.creditedTo ?? transfer.depositId));
  const state = transfer.creditedTo
    ? el('span', {}, 'Credited to ', el('b', { textContent: invoice?.reference ?? `#${transfer.creditedTo}` }))
    : el('span', { textContent: transfer.returnTx ? 'Sent back' : PROBLEMS[transfer.problem] ?? 'Crediting…' });
  const row = el('li', {},
    el('b', { className: 'sum', textContent: `${transfer.amount} ${symbol}` }),
    el('span', {}, 'from ', el('code', { textContent: short(transfer.from) })),
    state,
    txLink(transfer.txHash, 'Payment'),
  );
  if (transfer.creditTx && transfer.creditTx !== transfer.txHash) row.append(txLink(transfer.creditTx, 'Settlement'));
  if (transfer.returnTx) row.append(txLink(transfer.returnTx, 'Return'));
  return row;
}

function unmatchedRow(transfer, invoices) {
  const choices = invoices.filter((i) => i.status !== 'cancelled');
  const select = el('select', { ariaLabel: 'Invoice to assign this payment to' },
    ...choices.map((i) => el('option', { value: i.id, textContent: `${i.reference} (${i.amount} ${symbol})` })));
  const button = el('button', { textContent: 'Assign', disabled: choices.length === 0 });
  button.onclick = () => busy(button, 'Assigning…', async () => {
    await api('/api/assign', { key: transfer.key, invoiceId: select.value });
    toast('Payment assigned.');
  });
  return el('li', {},
    el('b', { className: 'sum', textContent: `${transfer.amount} ${symbol}` }),
    el('span', { textContent: PROBLEMS[transfer.problem] }),
    txLink(transfer.txHash, 'Payment'), select, button,
    el('details', {},
      el('summary', { textContent: 'Send it back instead' }),
      'Check that the sender can receive it, then run this in a terminal:',
      el('code', { textContent: `npm run owner -- return ${transfer.key} ${transfer.from} ${transfer.amount}` })));
}

async function refresh() {
  const state = await api('/api/state');
  const { invoices, transfers, watcher, balances } = state;
  $('#live').textContent = watcher.error ? `Retrying: ${watcher.error}` : `Live at ledger ${watcher.latestLedger}`;
  $('#live').classList.toggle('error', Boolean(watcher.error));

  // Redraw only on change, so an open dropdown is not reset every two seconds.
  const snapshot = JSON.stringify([invoices, transfers, balances]);
  if (snapshot === lastDrawn) return;
  lastDrawn = snapshot;

  symbol = state.symbol;
  $('#symbol').textContent = symbol;
  $('#credited').textContent = `${balances.credited} ${symbol}`;
  $('#unallocated').textContent = `${balances.unallocated} ${symbol}`;
  const link = $('#contract');
  link.textContent = short(state.contractId);
  link.href = `https://stellar.expert/explorer/testnet/contract/${state.contractId}`;

  const unmatched = transfers.filter((t) => t.problem);
  $('#unmatched-section').hidden = unmatched.length === 0;
  $('#unmatched').replaceChildren(...unmatched.map((t) => unmatchedRow(t, invoices)));
  $('#wall').replaceChildren(...invoices.map(hole));
  $('#empty').hidden = invoices.length > 0;
  $('#transfers').replaceChildren(...transfers.map((t) => transferRow(t, invoices)));
  $('#no-transfers').hidden = transfers.length > 0;
}

$('#create').onsubmit = (event) => {
  event.preventDefault();
  const form = event.target;
  const { reference, amount } = Object.fromEntries(new FormData(form));
  busy(form.querySelector('button'), 'Writing to the ledger…', async () => {
    await api('/api/invoices', { reference, amount });
    form.reset();
    toast('Invoice created. Open it to see its address.');
  });
};

poll(refresh);
