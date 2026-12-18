import { isValidCnpj } from './cnpj.ts';
import { parseMoney } from './money.ts';

export const brands = ['visa', 'mastercard', 'elo', 'amex'] as const;
export const modalities = ['debit', 'credit', 'credit_installments'] as const;
export type Brand = (typeof brands)[number];
export type Modality = (typeof modalities)[number];

export const MAX_INSTALLMENTS = 12;

// Dates stay as 'YYYY-MM-DD' strings: they compare correctly as text and have no timezone.
export interface SaleRow {
  saleDate: string;
  nsu: string;
  authorization: string;
  brand: Brand;
  modality: Modality;
  grossCents: number;
  feeCents: number;
  netCents: number;
  installment: number;
  installments: number;
  expectedPaymentDate: string;
  merchantCnpj: string;
}

export interface BankRow {
  date: string;
  description: string;
  nsu: string;
  installment: number;
  amountCents: number;
  balanceCents: number;
}

export type ParseResult<T> =
  { ok: true; value: T } | { ok: false; line: number; errors: string[] };

export const SALE_HEADER =
  'sale_date;nsu;authorization;brand;modality;gross_amount;fee_amount;net_amount;installment;installments;expected_payment_date;merchant_cnpj';
export const BANK_HEADER = 'date;description;document;amount;balance';

export function isRealDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const [, y, mo, d] = m.map(Number);
  const date = new Date(Date.UTC(y as number, (mo as number) - 1, d as number));
  return date.toISOString().slice(0, 10) === text;
}

function oneOf<T extends string>(
  list: readonly T[],
  value: string,
): value is T {
  return (list as readonly string[]).includes(value);
}

function done<T>(
  line: number,
  errors: string[],
  value: () => T,
): ParseResult<T> {
  return errors.length > 0
    ? { ok: false, line, errors }
    : { ok: true, value: value() };
}

// `line` is the 1-based line in the file, header included (first data row is line 2).
export function parseSaleRow(
  fields: string[],
  line: number,
): ParseResult<SaleRow> {
  if (fields.length !== 12) {
    return {
      ok: false,
      line,
      errors: [`expected 12 fields, got ${fields.length}`],
    };
  }
  const [
    saleDate = '',
    nsu = '',
    authorization = '',
    brand = '',
    modality = '',
    gross = '',
    fee = '',
    net = '',
    inst = '',
    insts = '',
    payDate = '',
    cnpj = '',
  ] = fields;
  const errors: string[] = [];

  const date = (name: string, v: string) => {
    if (!isRealDate(v))
      errors.push(`${name} must be a real date (YYYY-MM-DD): "${v}"`);
  };
  const money = (name: string, v: string) => {
    const cents = parseMoney(v);
    if (cents === null)
      errors.push(`${name} must be an amount like 1234,56: "${v}"`);
    return cents ?? 0;
  };
  const int = (name: string, v: string) => {
    const n = /^\d{1,2}$/.test(v) ? Number(v) : 0;
    if (n < 1 || n > MAX_INSTALLMENTS)
      errors.push(`${name} must be an integer from 1 to 12: "${v}"`);
    return n;
  };

  date('sale_date', saleDate);
  date('expected_payment_date', payDate);
  if (!/^\d{1,12}$/.test(nsu))
    errors.push(`nsu must be 1 to 12 digits: "${nsu}"`);
  if (authorization === '') errors.push('authorization is required');
  if (!oneOf(brands, brand))
    errors.push(`brand must be one of ${brands.join(', ')}: "${brand}"`);
  if (!oneOf(modalities, modality)) {
    errors.push(
      `modality must be one of ${modalities.join(', ')}: "${modality}"`,
    );
  }
  if (!isValidCnpj(cnpj))
    errors.push(`merchant_cnpj is not a valid CNPJ: "${cnpj}"`);

  const grossCents = money('gross_amount', gross);
  const feeCents = money('fee_amount', fee);
  const netCents = money('net_amount', net);
  const installment = int('installment', inst);
  const installments = int('installments', insts);

  if (errors.length === 0) {
    if (grossCents <= 0) errors.push('gross_amount must be greater than 0');
    if (netCents <= 0) errors.push('net_amount must be greater than 0');
    if (netCents !== grossCents - feeCents) {
      errors.push('net_amount must equal gross_amount - fee_amount');
    }
    if (installment > installments)
      errors.push('installment must not exceed installments');
    if (
      modality === 'credit_installments' ? installments < 2 : installments !== 1
    ) {
      errors.push(
        `installments must be ${modality === 'credit_installments' ? 'at least 2' : '1'} for ${modality}`,
      );
    }
    if (payDate < saleDate)
      errors.push('expected_payment_date must not be before sale_date');
  }

  return done(line, errors, () => ({
    saleDate,
    nsu,
    authorization,
    brand: brand as Brand,
    modality: modality as Modality,
    grossCents,
    feeCents,
    netCents,
    installment,
    installments,
    expectedPaymentDate: payDate,
    merchantCnpj: cnpj,
  }));
}

export function parseBankRow(
  fields: string[],
  line: number,
): ParseResult<BankRow> {
  if (fields.length !== 5) {
    return {
      ok: false,
      line,
      errors: [`expected 5 fields, got ${fields.length}`],
    };
  }
  const [
    date = '',
    description = '',
    document = '',
    amount = '',
    balance = '',
  ] = fields;
  const errors: string[] = [];

  if (!isRealDate(date))
    errors.push(`date must be a real date (YYYY-MM-DD): "${date}"`);
  if (description === '') errors.push('description is required');
  const doc = /^(\d{1,12})-(\d{1,2})$/.exec(document);
  const [, nsu = '', inst = ''] = doc ?? [];
  const installment = Number(inst);
  if (!doc || installment < 1 || installment > MAX_INSTALLMENTS) {
    errors.push(
      `document must be <nsu>-<installment> with installment 1 to 12: "${document}"`,
    );
  }
  const amountCents = parseMoney(amount);
  if (amountCents === null)
    errors.push(`amount must be an amount like 1234,56: "${amount}"`);
  else if (amountCents <= 0) errors.push('amount must be greater than 0');
  const balanceCents = parseMoney(balance);
  if (balanceCents === null)
    errors.push(`balance must be an amount like 1234,56: "${balance}"`);

  return done(line, errors, () => ({
    date,
    description,
    nsu,
    installment,
    amountCents: amountCents ?? 0,
    balanceCents: balanceCents ?? 0,
  }));
}
