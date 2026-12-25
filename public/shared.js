export const $ = (selector) => document.querySelector(selector);

/** Creates an element. Text is always set as text, never parsed as HTML. */
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export async function api(path, body) {
  const response = await fetch(path, body && {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

export const short = (address) => `${address.slice(0, 5)}…${address.slice(-5)}`;

export const txLink = (hash, text) =>
  el('a', {
    href: `https://stellar.expert/explorer/testnet/tx/${hash}`,
    target: '_blank', rel: 'noopener', textContent: text,
  });

export const STATUS = {
  open: 'Waiting for payment',
  partial: 'Partly paid',
  paid: 'Paid',
  overpaid: 'Overpaid',
  refunded: 'Refunded',
  cancelled: 'Cancelled',
};

export const refundNote = (invoice, symbol) =>
  invoice.refunded === '0' || invoice.status === 'refunded' ? '' : `, ${invoice.refunded} ${symbol} refunded`;

export function toast(message, isError = false) {
  const box = $('#toast');
  box.textContent = message;
  box.classList.toggle('error', isError);
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (box.hidden = true), isError ? 9000 : 4000);
}

/** Runs an action with its button disabled and labelled as busy. */
export async function busy(button, label, action) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await action();
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

/** Calls `refresh` now and every two seconds, never overlapping. */
export function poll(refresh) {
  const run = async () => {
    try {
      await refresh();
    } catch (error) {
      toast(`Could not refresh: ${error.message}`, true);
    }
    setTimeout(run, 2000);
  };
  run();
}
