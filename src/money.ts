/** Stellar Asset Contract tokens always use 7 decimals. */
const DECIMALS = 7;

/** Parses a decimal string such as "12.5" exactly, without floating point. */
export function parseAmount(text: string): bigint {
  const match = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(text.trim());
  if (!match) throw new Error('Enter an amount such as 25 or 12.50, with at most 7 decimals.');
  const units = BigInt(match[1]! + (match[2] ?? '').padEnd(DECIMALS, '0'));
  if (units === 0n) throw new Error('The amount must be more than zero.');
  return units;
}

export function formatAmount(units: bigint): string {
  const sign = units < 0n ? '-' : '';
  const digits = (units < 0n ? -units : units).toString().padStart(DECIMALS + 1, '0');
  const fraction = digits.slice(-DECIMALS).replace(/0+$/, '');
  return `${sign}${digits.slice(0, -DECIMALS)}${fraction && `.${fraction}`}`;
}
