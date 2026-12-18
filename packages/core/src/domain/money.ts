// Money is always an integer number of cents. A JS number is exact for integers up
// to 2^53 - 1 (about 9e15 cents), far above any card sale; see ADR 0002.

// Parses the Brazilian format "1234,56" with string operations only, never via float.
// Strict on purpose: exactly two decimals, no thousands separator, no sign.
export function parseMoney(text: string): number | null {
  const m = /^(0|[1-9]\d*),(\d{2})$/.exec(text);
  if (!m) return null;
  const [, int = '', frac = ''] = m;
  const cents = Number(int) * 100 + Number(frac);
  return Number.isSafeInteger(cents) ? cents : null;
}

export function formatMoney(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new RangeError(`invalid amount in cents: ${cents}`);
  }
  return `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, '0')}`;
}
