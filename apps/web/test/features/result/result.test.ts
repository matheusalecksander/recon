import { describe, expect, it } from 'vitest';
import {
  axisTicks,
  brandArcs,
  csvFilename,
  type Discrepancy,
  difference,
  dueSeries,
  hitRate,
  missTotals,
  pagerReducer,
  pagerStart,
  pairBars,
  typeShares,
} from '../../../src/features/result/result.ts';
import type { Summary } from '../../../src/lib/api.ts';

const summary = (over: Partial<Summary> = {}): Summary => ({
  cutoffDate: '2026-10-31',
  discrepancies: {
    missing_credit: { count: 3, cents: 600 },
    amount_mismatch: { count: 1, cents: 200 },
    fee_above_contract: { count: 0, cents: 0 },
    duplicate_credit: { count: 1, cents: 100 },
    unexpected_credit: { count: 0, cents: 0 },
  },
  pending: { count: 10, cents: 5000 },
  period: { from: '2026-01-01', to: '2026-06-30' },
  sales: { total: 100, matched: 80, pending: 10, mismatched: 10 },
  bank: { total: 90, matched: 85, mismatched: 5 },
  byBrand: { visa: { count: 2, cents: 300 }, elo: { count: 1, cents: 100 } },
  byDueDate: [],
  ...over,
});

describe('summary math', () => {
  it('sums the types and computes the hit rate over due sales', () => {
    expect(missTotals(summary())).toEqual({ count: 5, cents: 900 });
    const r = hitRate(summary());
    expect(r).toEqual({ due: 90, matched: 80, ratio: 80 / 90 });
    expect(
      hitRate(
        summary({ sales: { total: 5, matched: 0, pending: 5, mismatched: 0 } }),
      ).ratio,
    ).toBeNull();
  });
  it('puts both bars on the scale of the larger file', () => {
    const b = pairBars(summary());
    expect(b.sales.map((s) => s.width)).toEqual([0.8, 0.1, 0.1]);
    expect(b.bank[0]?.width).toBeCloseTo(0.85);
  });
  it('shares cents between types, all zero when nothing is wrong', () => {
    expect(typeShares(summary())[0]?.share).toBeCloseTo(600 / 900);
    const clean = summary({ discrepancies: {} });
    expect(typeShares(clean).every((t) => t.share === 0)).toBe(true);
  });
  it('builds donut arcs that cover the circle in order', () => {
    const arcs = brandArcs(summary().byBrand);
    expect(arcs.map((a) => a.key)).toEqual([
      'visa',
      'mastercard',
      'elo',
      'amex',
    ]);
    expect(arcs[0]).toMatchObject({ from: 0, to: 0.75 });
    expect(arcs[2]?.to).toBeCloseTo(1);
    expect(brandArcs({ unknown: { count: 1, cents: 10 } }).at(-1)?.key).toBe(
      'unknown',
    );
  });
});

describe('dueSeries', () => {
  const days = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
      count: 1,
      cents: 100,
    }));
  it('keeps days when they fit and finds the peak', () => {
    const rows = days(10);
    rows[4] = { date: rows[4]?.date ?? '', count: 1, cents: 900 };
    const s = dueSeries(rows);
    expect(s.unit).toBe('day');
    expect(s.buckets).toHaveLength(10);
    expect(s.peak?.cents).toBe(900);
  });
  it('groups by week, then by month, past 40 points', () => {
    const w = dueSeries(days(300));
    expect(w.unit).toBe('month');
    expect(w.buckets.reduce((n, b) => n + b.cents, 0)).toBe(30000);
    const weeks = dueSeries(days(120));
    expect(weeks.unit).toBe('week');
    expect(weeks.buckets[0]?.from).toBe('2025-12-29'); // Monday of the week of 2026-01-01
    expect(weeks.buckets.reduce((n, b) => n + b.count, 0)).toBe(120);
  });
  it('has no peak without data', () => {
    expect(dueSeries([]).peak).toBeNull();
  });
  it('picks sparse axis ticks', () => {
    expect(axisTicks(3)).toEqual([0, 1, 2]);
    expect(axisTicks(41)).toEqual([0, 10, 20, 30, 40]);
  });
});

describe('difference', () => {
  const d = (over: Partial<Discrepancy>): Discrepancy => ({
    id: '1',
    type: 'missing_credit',
    nsu: '1',
    installment: 1,
    expectedCents: null,
    actualCents: null,
    saleDate: null,
    brand: null,
    expectedPaymentDate: null,
    ...over,
  });
  it('is negative when the store received less, positive for extra credit', () => {
    expect(difference(d({ expectedCents: 500 }))).toBe(-500);
    expect(
      difference(
        d({ type: 'amount_mismatch', expectedCents: 9651, actualCents: 9410 }),
      ),
    ).toBe(-241);
    expect(
      difference(
        d({ type: 'duplicate_credit', expectedCents: 100, actualCents: 100 }),
      ),
    ).toBe(100);
    expect(
      difference(d({ type: 'unexpected_credit', actualCents: 3720 })),
    ).toBe(3720);
  });
  it('treats a higher fee as a loss', () => {
    expect(
      difference(
        d({ type: 'fee_above_contract', expectedCents: 249, actualCents: 312 }),
      ),
    ).toBe(-63);
  });
});

describe('csvFilename', () => {
  it('slugs the period and falls back to the id', () => {
    expect(csvFilename('jan. a jun. de 2026', 'x')).toBe(
      'recon-jan-a-jun-de-2026.csv',
    );
    expect(csvFilename('março de 2026', 'x')).toBe('recon-marco-de-2026.csv');
    expect(csvFilename(null, 'abc')).toBe('recon-abc.csv');
  });
});

describe('pagerReducer', () => {
  it('goes forward keeping cursors and back to the first page', () => {
    let s = pagerReducer(pagerStart, { type: 'next', cursor: '50' });
    s = pagerReducer(s, { type: 'next', cursor: '100' });
    expect(s.cursors).toEqual([null, '50', '100']);
    s = pagerReducer(s, { type: 'prev' });
    expect(s.cursors).toEqual([null, '50']);
    expect(
      pagerReducer(pagerReducer(s, { type: 'prev' }), { type: 'prev' }),
    ).toEqual(pagerStart);
    expect(pagerReducer(s, { type: 'reset' })).toEqual(pagerStart);
  });
});
