import { describe, expect, it } from 'vitest';
import type { Job } from '../../src/lib/api.ts';
import {
  formatBRL,
  formatInt,
  formatPercent,
  formatPeriod,
} from '../../src/lib/format.ts';
import { jobState } from '../../src/lib/job-view.ts';

describe('formatBRL', () => {
  it('formats cents with thousands separator and a plain space after R$', () => {
    expect(formatBRL(123456)).toBe('R$ 1.234,56');
    expect(formatBRL(5)).toBe('R$ 0,05');
    expect(formatBRL(100000000)).toBe('R$ 1.000.000,00');
  });
  it('handles zero and negatives', () => {
    expect(formatBRL(0)).toBe('R$ 0,00');
    expect(formatBRL(-123456)).toBe('-R$ 1.234,56');
  });
  it('never emits a non-breaking space', () => {
    expect(formatBRL(123456)).not.toContain('\u00a0');
  });
});

describe('formatInt and formatPercent', () => {
  it('groups thousands', () => {
    expect(formatInt(100000)).toBe('100.000');
    expect(formatInt(999)).toBe('999');
    expect(formatInt(1000)).toBe('1.000');
  });
  it('uses a decimal comma, at most one digit', () => {
    expect(formatPercent(0.989)).toBe('98,9%');
    expect(formatPercent(0.375)).toBe('37,5%');
    expect(formatPercent(1)).toBe('100%');
  });
});

describe('formatPeriod', () => {
  it('uses the full month name inside one month', () => {
    expect(formatPeriod({ from: '2026-10-01', to: '2026-10-31' })).toBe(
      'outubro de 2026',
    );
    expect(formatPeriod({ from: '2026-03-05', to: '2026-03-05' })).toBe(
      'março de 2026',
    );
  });
  it('abbreviates months across one year', () => {
    expect(formatPeriod({ from: '2026-01-02', to: '2026-06-30' })).toBe(
      'jan. a jun. de 2026',
    );
  });
  it('repeats the year across years', () => {
    expect(formatPeriod({ from: '2025-12-20', to: '2026-01-10' })).toBe(
      'dez. de 2025 a jan. de 2026',
    );
  });
  it('is null without data', () => {
    expect(formatPeriod(null)).toBeNull();
    expect(formatPeriod({ from: null, to: null })).toBeNull();
  });
});

const job = (over: Partial<Job>): Job => ({
  id: 'x',
  status: 'processing',
  createdAt: '2026-12-18T14:02:00Z',
  queuedAt: null,
  ingestedAt: null,
  reconciledAt: null,
  contract: {},
  summary: null,
  failureReason: null,
  totals: { sales: null, bank: null },
  processed: { sales: 0, bank: 0, invalid: { sales: 0, bank: 0 } },
  ...over,
});

describe('jobState', () => {
  it('shows percentage only when totals are known', () => {
    expect(jobState(job({})).text).toBe('Processando');
    expect(
      jobState(
        job({
          totals: { sales: 100, bank: 100 },
          processed: { sales: 50, bank: 48, invalid: { sales: 0, bank: 0 } },
        }),
      ).text,
    ).toBe('Processando 49%');
  });
  it('reports misses or a clean result', () => {
    const summary = { discrepancies: { a: { count: 1127, cents: 1 } } };
    expect(
      jobState(job({ status: 'reconciled', summary: summary as never })),
    ).toEqual({ text: '1.127 não bateram', tone: 'miss' });
    expect(jobState(job({ status: 'reconciled' })).tone).toBe('ok');
  });
});
