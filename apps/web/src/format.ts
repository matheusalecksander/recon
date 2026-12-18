const int = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
const pct = new Intl.NumberFormat('pt-BR', {
  style: 'percent',
  maximumFractionDigits: 1,
});

export const formatInt = (n: number) => int.format(n);

// Built from integer parts so cents never pass through a float, and so Intl's
// non-breaking space after "R$" does not leak into the text.
export function formatBRL(cents: number): string {
  const abs = Math.abs(cents);
  const frac = String(abs % 100).padStart(2, '0');
  return `${cents < 0 ? '-' : ''}R$ ${int.format(Math.floor(abs / 100))},${frac}`;
}

// Takes a ratio: 0.989 -> "98,9%".
export const formatPercent = (ratio: number) => pct.format(ratio);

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
const short = (m: number) => `${(MONTHS[m] ?? '').slice(0, 3)}.`;

function parseDate(d: string) {
  const [y, m, day] = d.split('-').map(Number);
  return { y: y ?? 0, m: (m ?? 1) - 1, day: day ?? 1 };
}

// "outubro de 2026", "jan. a jun. de 2026", "dez. de 2025 a jan. de 2026"; null when unknown.
export function formatPeriod(
  period: { from: string | null; to: string | null } | null | undefined,
): string | null {
  if (!period?.from || !period.to) return null;
  const a = parseDate(period.from);
  const b = parseDate(period.to);
  if (a.y === b.y && a.m === b.m) return `${MONTHS[a.m]} de ${a.y}`;
  if (a.y === b.y) return `${short(a.m)} a ${short(b.m)} de ${a.y}`;
  return `${short(a.m)} de ${a.y} a ${short(b.m)} de ${b.y}`;
}

// "18/12, 14:02" in the browser's time zone.
export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const formatCreated = (iso: string) =>
  `Criada em ${formatDateTime(iso)}`;

// "2026-10-15" -> "15/10/2026".
export function formatDate(d: string): string {
  const { y, m, day } = parseDate(d);
  return `${String(day).padStart(2, '0')}/${String(m + 1).padStart(2, '0')}/${y}`;
}

// Elapsed time: "1,9 s" under a minute (tenths truncated, so it never runs ahead), "1 min 4 s" after.
export function formatElapsed(ms: number): string {
  const tenths = Math.floor(Math.max(0, ms) / 100);
  if (tenths < 600) return `${Math.floor(tenths / 10)},${tenths % 10} s`;
  const s = Math.floor(tenths / 10);
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}
