// Pure logic of the "Nova conciliação" screen: file checks, preview rows and fee conversion.
import { formatBRL } from './format.ts';

// Copied from packages/core/src/domain/rows.ts (brands, modalities, SALE_HEADER, BANK_HEADER).
// The web app does not depend on @recon/core, and its index pulls the AWS SDK.
export const BRANDS = ['visa', 'mastercard', 'elo', 'amex'] as const;
export const MODALITIES = ['debit', 'credit', 'credit_installments'] as const;
export type Brand = (typeof BRANDS)[number];
export type Modality = (typeof MODALITIES)[number];
export const SALE_COLUMNS =
  'sale_date;nsu;authorization;brand;modality;gross_amount;fee_amount;net_amount;installment;installments;expected_payment_date;merchant_cnpj'.split(
    ';',
  );
export const BANK_COLUMNS = 'date;description;document;amount;balance'.split(
  ';',
);

export const BRAND_NAMES: Record<Brand, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  elo: 'Elo',
  amex: 'Amex',
};
export const MODALITY_NAMES: Record<Modality, string> = {
  debit: 'Débito',
  credit: 'Crédito à vista',
  credit_installments: 'Parcelado',
};

// ---- CSV check ----

export type CsvCheck =
  | { ok: true; rows: number; columns: number; preview: string[][] }
  | { ok: false; reason: string };

const names = (list: string[]) =>
  list.length > 3
    ? `${list.slice(0, 3).join(', ')} e mais ${list.length - 3}`
    : list.join(', ');

// Compares the header with the expected one exactly, like the worker does (order matters).
// CRLF is accepted: the worker reads lines with readline, which drops the \r.
// A BOM is rejected: the worker sees it glued to the first column name and fails the file.
export function inspectCsv(
  text: string,
  expected: readonly string[],
  previewRows = 5,
): CsvCheck {
  if (text === '') return { ok: false, reason: 'Arquivo vazio' };
  const lines = text
    .split('\n')
    .map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.at(-1) === '') lines.pop(); // the newline that ends the last line
  const header = lines[0] ?? '';
  if (header.startsWith('\uFEFF'))
    return {
      ok: false,
      reason: 'O arquivo começa com BOM. Salve como UTF-8 sem BOM',
    };
  const found = header.split(';');
  if (found.join(';') !== expected.join(';')) {
    const missing = expected.filter((c) => !found.includes(c));
    const extra = found.filter((c) => !expected.includes(c));
    const parts = [];
    if (missing.length) parts.push(`Faltam colunas: ${names(missing)}`);
    if (extra.length)
      parts.push(
        `${extra.length === 1 ? 'Coluna inesperada' : 'Colunas inesperadas'}: ${names(extra)}`,
      );
    return {
      ok: false,
      reason: parts.join('. ') || 'Colunas fora de ordem',
    };
  }
  const rows = lines.length - 1;
  if (rows === 0) return { ok: false, reason: 'Arquivo sem linhas de dados' };
  return {
    ok: true,
    rows,
    columns: expected.length,
    preview: lines.slice(1, 1 + previewRows).map((l) => l.split(';')),
  };
}

// ---- Preview of the sales file ----

export interface SalePreview {
  date: string;
  nsu: string;
  brand: string;
  modality: string;
  gross: string;
  fee: string;
  net: string;
  installment: string;
}

const brandName = (v: string) => BRAND_NAMES[v as Brand] ?? v;
const modalityName = (v: string) => MODALITY_NAMES[v as Modality] ?? v;
// "2026-10-01" -> "01/10/2026"; anything else is shown as it came.
const dateBR = (v: string) =>
  v.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1');
// "1234,56" -> "R$ 1.234,56"; anything else is shown as it came.
function money(v: string) {
  const m = /^(\d+),(\d{2})$/.exec(v);
  return m ? formatBRL(Number(m[1]) * 100 + Number(m[2])) : v;
}

// Columns follow SALE_COLUMNS: 0 date, 1 nsu, 3 brand, 4 modality, 5 gross, 6 fee, 7 net, 8 installment, 9 installments.
export function previewSales(rows: string[][]): SalePreview[] {
  return rows.map((f) => ({
    date: dateBR(f[0] ?? ''),
    nsu: f[1] ?? '',
    brand: brandName(f[3] ?? ''),
    modality: modalityName(f[4] ?? ''),
    gross: money(f[5] ?? ''),
    fee: money(f[6] ?? ''),
    net: money(f[7] ?? ''),
    installment: `${f[8] ?? ''}/${f[9] ?? ''}`,
  }));
}

// ---- Fees: text in the inputs <-> basis points ----

// "2,49" -> 249, "1" -> 100, "0,5" -> 50. Comma only (the input shows a comma); at most 2 decimals,
// 0 to 100. Integer math, no floats. null for empty or invalid text.
export function parsePercent(text: string): number | null {
  const m = /^(\d{1,3})(?:,(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const bps = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return bps <= 10_000 ? bps : null;
}

// 249 -> "2,49", 100 -> "1,00".
export const formatBps = (bps: number) =>
  `${Math.floor(bps / 100)},${String(bps % 100).padStart(2, '0')}`;

export type Fees = Record<Brand, Record<Modality, string>>;
export type Contract = Record<Brand, Record<Modality, number>>;

const mapFees = <T>(cell: (b: Brand, m: Modality) => T) =>
  Object.fromEntries(
    BRANDS.map((b) => [
      b,
      Object.fromEntries(MODALITIES.map((m) => [m, cell(b, m)])),
    ]),
  );

export const emptyFees = () => mapFees(() => '') as Fees;

// Reads a contract (job.contract or contract.json) as input texts; null unless all 12 values are valid.
// Extra keys are ignored. The API takes integer bps 0..10000.
export function feesFromContract(value: unknown): Fees | null {
  const bps = (b: Brand, m: Modality) => {
    const v = (value as Record<string, Record<string, unknown>> | null)?.[b]?.[
      m
    ];
    return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10_000
      ? (v as number)
      : null;
  };
  if (BRANDS.some((b) => MODALITIES.some((m) => bps(b, m) === null)))
    return null;
  return mapFees((b, m) => formatBps(bps(b, m) as number)) as Fees;
}

export function feesToContract(fees: Fees): Contract | null {
  const out = mapFees((b, m) => parsePercent(fees[b][m]));
  return BRANDS.every((b) => MODALITIES.every((m) => out[b]?.[m] != null))
    ? (out as Contract)
    : null;
}

export const countFilledFees = (fees: Fees) =>
  BRANDS.flatMap((b) => MODALITIES.map((m) => fees[b][m])).filter(
    (t) => parsePercent(t) !== null,
  ).length;

export const FEE_CELLS = BRANDS.length * MODALITIES.length;

// ---- Sizes and the start button ----

const MB = 1024 * 1024;
const oneDecimal = (n: number) =>
  new Intl.NumberFormat('pt-BR', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(n);

export function formatSize(bytes: number): string {
  if (bytes >= MB) return `${oneDecimal(bytes / MB)} MB`;
  if (bytes >= 1024) return `${oneDecimal(bytes / 1024)} KB`;
  return `${bytes} B`;
}

// "4,1 de 6,6 MB": both numbers in the unit of the total.
export function formatProgress(loaded: number, total: number): string {
  const [unit, div] = total >= MB ? ['MB', MB] : ['KB', 1024];
  return `${oneDecimal(loaded / div)} de ${oneDecimal(total / div)} ${unit}`;
}

export type FileState = 'missing' | 'invalid' | 'ok';

// Why the start button is disabled; null when everything is ready.
export function startBlocker(s: {
  sales: FileState;
  bank: FileState;
  fees: boolean;
}): string | null {
  if (s.sales === 'missing') return 'Escolha as vendas para continuar.';
  if (s.sales === 'invalid')
    return 'Troque o arquivo de vendas para continuar.';
  if (s.bank === 'missing') return 'Escolha o extrato para continuar.';
  if (s.bank === 'invalid')
    return 'Troque o arquivo do extrato para continuar.';
  if (!s.fees) return 'Preencha as 12 taxas para continuar.';
  return null;
}
