import type { CountCents, Job, Summary } from '../../lib/api.ts';

export type TypeKey =
  | 'missing_credit'
  | 'amount_mismatch'
  | 'fee_above_contract'
  | 'duplicate_credit'
  | 'unexpected_credit';

export interface TypeMeta {
  key: TypeKey;
  label: string;
  chip: string;
  hint: string;
  shade: string; // CSS color, from light to dark in the order of the list
}

export const TYPES: TypeMeta[] = [
  {
    key: 'missing_credit',
    label: 'Crédito não recebido',
    chip: 'Não recebido',
    hint: 'A venda venceu e o crédito não está no extrato.',
    shade: 'var(--accent-light)',
  },
  {
    key: 'amount_mismatch',
    label: 'Valor diferente',
    chip: 'Valor diferente',
    hint: 'O crédito veio com valor diferente do esperado.',
    shade: 'var(--accent)',
  },
  {
    key: 'fee_above_contract',
    label: 'Taxa acima do contrato',
    chip: 'Taxa acima',
    hint: 'A taxa cobrada passou do que o contrato prevê.',
    shade: 'var(--accent-2)',
  },
  {
    key: 'duplicate_credit',
    label: 'Crédito em dobro',
    chip: 'Em dobro',
    hint: 'A mesma parcela foi creditada mais de uma vez.',
    shade: 'var(--accent-3)',
  },
  {
    key: 'unexpected_credit',
    label: 'Crédito sem venda',
    chip: 'Sem venda',
    hint: 'Há um crédito no extrato sem venda correspondente.',
    shade: 'var(--accent-4)',
  },
];

export const typeMeta = (key: string) => TYPES.find((t) => t.key === key);

const zero: CountCents = { count: 0, cents: 0 };
export const typeTotals = (s: Summary, key: TypeKey) =>
  s.discrepancies[key] ?? zero;

export function missTotals(s: Summary): CountCents {
  return TYPES.reduce(
    (acc, t) => {
      const d = typeTotals(s, t.key);
      return { count: acc.count + d.count, cents: acc.cents + d.cents };
    },
    { count: 0, cents: 0 },
  );
}

// Share of the sales that were due by the statement's last date and matched.
export function hitRate(s: Summary) {
  const due = s.sales.total - s.sales.pending;
  return {
    due,
    matched: s.sales.matched,
    ratio: due > 0 ? s.sales.matched / due : null,
  };
}

export const elapsedMs = (job: Job) =>
  job.queuedAt && job.reconciledAt
    ? Date.parse(job.reconciledAt) - Date.parse(job.queuedAt)
    : null;

export interface Segment {
  key: 'matched' | 'pending' | 'miss';
  count: number;
  width: number; // fraction of the shared scale, 0..1
}

// Both bars use the larger file as 100%, so their lengths compare directly.
export function pairBars(s: Summary) {
  const scale = Math.max(s.sales.total, s.bank.total, 1);
  const seg = (key: Segment['key'], count: number): Segment => ({
    key,
    count,
    width: count / scale,
  });
  return {
    sales: [
      seg('matched', s.sales.matched),
      seg('pending', s.sales.pending),
      seg('miss', s.sales.mismatched),
    ],
    bank: [seg('matched', s.bank.matched), seg('miss', s.bank.mismatched)],
  };
}

// Fractions of the stacked bar and of the list, by cents at stake; all zero when nothing is wrong.
export function typeShares(s: Summary) {
  const total = missTotals(s).cents;
  return TYPES.map((t) => {
    const d = typeTotals(s, t.key);
    return { ...t, ...d, share: total > 0 ? d.cents / total : 0 };
  });
}

export const BRANDS = [
  { key: 'visa', label: 'Visa', shade: 'var(--accent-light)' },
  { key: 'mastercard', label: 'Mastercard', shade: 'var(--accent)' },
  { key: 'elo', label: 'Elo', shade: 'var(--accent-2)' },
  { key: 'amex', label: 'Amex', shade: 'var(--accent-3)' },
  // Credits without a sale line have no brand.
  { key: 'unknown', label: 'Sem venda', shade: 'var(--accent-4)' },
];

// Brands with something to show, with the donut arc as fractions [from, to) of the circle.
export function brandArcs(byBrand: Record<string, CountCents>) {
  const rows = BRANDS.map((b) => ({ ...b, cents: byBrand[b.key]?.cents ?? 0 }));
  const total = rows.reduce((n, r) => n + r.cents, 0);
  let at = 0;
  return rows
    .filter(
      (r) =>
        r.cents > 0 || ['visa', 'mastercard', 'elo', 'amex'].includes(r.key),
    )
    .map((r) => {
      const share = total > 0 ? r.cents / total : 0;
      const arc = { ...r, share, from: at, to: at + share };
      at += share;
      return arc;
    });
}

export interface DueBucket {
  from: string; // first day of the bucket, YYYY-MM-DD
  cents: number;
  count: number;
}
export type DueUnit = 'day' | 'week' | 'month';

const MAX_POINTS = 40;

// UTC math on the calendar date, so time zones and DST never move a day.
function weekStart(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday
  return d.toISOString().slice(0, 10);
}

// Days when they fit, else weeks, else months. Buckets come out sorted by date.
export function dueSeries(rows: Summary['byDueDate']): {
  unit: DueUnit;
  buckets: DueBucket[];
  peak: DueBucket | null;
} {
  const group = (unit: DueUnit) => {
    const keyOf = (d: string) =>
      unit === 'day'
        ? d
        : unit === 'week'
          ? weekStart(d)
          : `${d.slice(0, 7)}-01`;
    const map = new Map<string, DueBucket>();
    for (const r of rows) {
      const k = keyOf(r.date);
      const b = map.get(k) ?? { from: k, cents: 0, count: 0 };
      b.cents += r.cents;
      b.count += r.count;
      map.set(k, b);
    }
    return [...map.values()].sort((a, b) => a.from.localeCompare(b.from));
  };
  let unit: DueUnit = 'day';
  let buckets = group(unit);
  for (const next of ['week', 'month'] as const) {
    if (buckets.length <= MAX_POINTS) break;
    unit = next;
    buckets = group(unit);
  }
  const peak = buckets.reduce<DueBucket | null>(
    (best, b) => (!best || b.cents > best.cents ? b : best),
    null,
  );
  return { unit, buckets, peak };
}

const MONTHS = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];

// Short axis label: "15/10" for a day or week start, "out. 26" for a month.
export function bucketShort(b: DueBucket, unit: DueUnit) {
  const [y = '', m = '1', d = '1'] = b.from.split('-');
  return unit === 'month'
    ? `${MONTHS[Number(m) - 1]?.slice(0, 3)}. ${y.slice(2)}`
    : `${d}/${m}`;
}

// Long label for the peak line.
export function bucketLong(b: DueBucket, unit: DueUnit) {
  const [y = '', m = '1', d = '1'] = b.from.split('-');
  const month = MONTHS[Number(m) - 1];
  if (unit === 'month') return `${month} de ${y}`;
  if (unit === 'week') return `semana de ${Number(d)} de ${month}`;
  return `${Number(d)} de ${month}`;
}

export const DUE_UNIT_TEXT: Record<DueUnit, { by: string; peak: string }> = {
  day: { by: 'por dia', peak: 'dia' },
  week: { by: 'por semana', peak: 'semana' },
  month: { by: 'por mês', peak: 'mês' },
};

// Indexes of the buckets that get an axis label: first, last and a few between.
export function axisTicks(n: number, wanted = 5): number[] {
  if (n <= wanted) return [...Array(n).keys()];
  return Array.from({ length: wanted }, (_, i) =>
    Math.round((i * (n - 1)) / (wanted - 1)),
  );
}

export interface Discrepancy {
  id: string;
  type: TypeKey;
  nsu: string;
  installment: number | null;
  expectedCents: number | null;
  actualCents: number | null;
  saleDate: string | null;
  brand: string | null;
  expectedPaymentDate: string | null;
}

// Signed effect on what the store receives: negative when it got less than it should. For a fee
// the "expected" and "actual" are fees, so a higher fee is a loss; a duplicate credit is all surplus.
export function difference(d: Discrepancy): number | null {
  if (d.type === 'duplicate_credit') return d.actualCents;
  if (d.type === 'fee_above_contract')
    return d.expectedCents === null || d.actualCents === null
      ? null
      : d.expectedCents - d.actualCents;
  if (d.expectedCents === null && d.actualCents === null) return null;
  return (d.actualCents ?? 0) - (d.expectedCents ?? 0);
}

// File name for the report: "recon-jan-a-jun-de-2026.csv", the job id when there is no period.
export function csvFilename(label: string | null, id: string) {
  const slug = (label ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `recon-${slug || id}.csv`;
}

// Cursor pagination only goes forward, so going back keeps the cursor of every page seen.
export interface PagerState {
  cursors: (string | null)[]; // cursor that loads each visited page; the last one is current
}
export type PagerAction =
  { type: 'next'; cursor: string } | { type: 'prev' } | { type: 'reset' };

export const pagerStart: PagerState = { cursors: [null] };

export function pagerReducer(s: PagerState, a: PagerAction): PagerState {
  switch (a.type) {
    case 'next':
      return { cursors: [...s.cursors, a.cursor] };
    case 'prev':
      return s.cursors.length > 1 ? { cursors: s.cursors.slice(0, -1) } : s;
    case 'reset':
      return pagerStart;
  }
}

export const pageIndex = (s: PagerState) => s.cursors.length - 1;
