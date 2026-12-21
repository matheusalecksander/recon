import { describe, expect, it } from 'vitest';
import {
  type Expected,
  type JobView,
  median,
  mismatches,
  phases,
} from '../src/check.ts';

const expected: Expected = {
  cutoffDate: '2026-09-28',
  pending: { count: 3, cents: 900 },
  counts: {
    missing_credit: 2,
    amount_mismatch: 1,
    fee_above_contract: 0,
    duplicate_credit: 1,
    invalid_cnpj: 1,
  },
  divergences: [{}, {}, {}, {}],
  invalidRows: [{}],
};

const job = (over: Partial<JobView> = {}): JobView => ({
  status: 'reconciled',
  queuedAt: '2026-12-18T10:00:00.000Z',
  ingestedAt: '2026-12-18T10:00:01.500Z',
  reconciledAt: '2026-12-18T10:00:01.700Z',
  processed: { invalid: { sales: 1, bank: 0 } },
  summary: {
    cutoffDate: '2026-09-28',
    pending: { count: 3, cents: 900 },
    discrepancies: {
      missing_credit: { count: 2 },
      amount_mismatch: { count: 1 },
      fee_above_contract: { count: 0 },
      duplicate_credit: { count: 1 },
      unexpected_credit: { count: 0 },
    },
  },
  ...over,
});

describe('mismatches', () => {
  it('is empty when the job matches the answer key', () => {
    expect(mismatches(job(), expected)).toEqual([]);
  });

  it('names each count that differs', () => {
    const j = job();
    if (!j.summary) throw new Error('fixture has a summary');
    j.summary.discrepancies.amount_mismatch = { count: 2 };
    j.summary.discrepancies.unexpected_credit = { count: 1 };
    expect(mismatches(j, expected)).toEqual([
      'amount_mismatch: 2, expected 1',
      'unexpected_credit: 1, expected 0',
    ]);
  });

  it('checks pending, cutoff and invalid rows', () => {
    const j = job({ processed: { invalid: { sales: 0, bank: 0 } } });
    if (!j.summary) throw new Error('fixture has a summary');
    j.summary.pending = { count: 3, cents: 901 };
    j.summary.cutoffDate = '2026-09-27';
    expect(mismatches(j, expected)).toEqual([
      'cutoffDate: 2026-09-27, expected 2026-09-28',
      'pending: 3 / 901 cents, expected 3 / 900 cents',
      'invalid rows: 0, expected 1',
    ]);
  });

  it('reports a job that did not reconcile', () => {
    expect(
      mismatches(job({ status: 'failed', summary: null }), expected),
    ).toEqual(['status: failed, expected reconciled']);
  });
});

describe('phases', () => {
  it('splits the run at ingestion', () => {
    expect(phases(job())).toEqual({
      totalMs: 1700,
      ingestMs: 1500,
      matchMs: 200,
    });
  });
});

describe('median', () => {
  it('takes the middle value, or the mean of the two middle ones', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});
