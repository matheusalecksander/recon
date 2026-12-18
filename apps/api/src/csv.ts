import { formatMoney } from '@recon/core/domain';

export const CSV_HEADER = [
  'type',
  'nsu',
  'installment',
  'sales_line',
  'bank_line',
  'sale_date',
  'brand',
  'modality',
  'expected_payment_date',
  'expected_amount',
  'actual_amount',
  'difference',
].join(';');

// Text that came from a file must not be read as a formula by a spreadsheet: a leading
// = + - @ (or tab / CR) gets a quote prefix. Then ; " and line breaks force quoting.
export function csvText(value: string | null | undefined): string {
  if (value === null || value === undefined) return '';
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[;"\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

// Amounts are numbers we format ourselves (decimal comma, as in the input files); a
// negative difference keeps its sign and is deliberately not run through csvText.
export function csvMoney(cents: number | null): string {
  if (cents === null) return '';
  return `${cents < 0 ? '-' : ''}${formatMoney(Math.abs(cents))}`;
}

export interface DiscrepancyCsvRow {
  type: string;
  nsu: string;
  installment: number;
  sales_line: number | null;
  bank_line: number | null;
  sale_date: string | null;
  brand: string | null;
  modality: string | null;
  expected_payment_date: string | null;
  expected_cents: string | null; // bigint arrives as a string
  actual_cents: string | null;
}

// difference = actual - expected, with a missing side counted as zero
// (a missing credit is negative, an unexpected credit is positive).
export function csvLine(d: DiscrepancyCsvRow): string {
  const expected = d.expected_cents === null ? null : Number(d.expected_cents);
  const actual = d.actual_cents === null ? null : Number(d.actual_cents);
  return `${[
    csvText(d.type),
    csvText(d.nsu),
    d.installment,
    d.sales_line ?? '',
    d.bank_line ?? '',
    d.sale_date ?? '',
    csvText(d.brand),
    csvText(d.modality),
    d.expected_payment_date ?? '',
    csvMoney(expected),
    csvMoney(actual),
    csvMoney((actual ?? 0) - (expected ?? 0)),
  ].join(';')}\n`;
}
