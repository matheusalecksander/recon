import { describe, expect, it } from 'vitest';
import {
  bars,
  fileProgress,
  lotStates,
  milestones,
  newMilestones,
  overall,
  stepStates,
} from '../../../src/features/progress/progress.ts';
import type { Job } from '../../../src/lib/api.ts';
import { formatElapsed } from '../../../src/lib/format.ts';

const job = (over: Partial<Job> = {}): Job => ({
  id: 'j',
  status: 'processing',
  createdAt: '2026-12-18T12:00:00Z',
  queuedAt: '2026-12-18T12:00:00Z',
  ingestedAt: null,
  reconciledAt: null,
  contract: null,
  summary: null,
  failureReason: null,
  totals: { sales: 100_000, bank: 98_430 },
  processed: { sales: 0, bank: 0, invalid: { sales: 0, bank: 0 } },
  ...over,
});
const read = (sales: number, bank: number, bad = { sales: 0, bank: 0 }) => ({
  sales,
  bank,
  invalid: bad,
});

describe('fileProgress / overall', () => {
  it('derives lots from the counters and counts rejected rows as read', () => {
    const j = job({ processed: read(48_210, 26_000, { sales: 5, bank: 3 }) });
    expect(fileProgress(j, 'sales')).toMatchObject({
      read: 48_215,
      lots: 100,
      lotsDone: 48,
    });
    expect(fileProgress(j, 'bank')).toMatchObject({
      lots: 99,
      lotsDone: 26,
      invalid: 3,
    });
    expect(overall(j)).toMatchObject({ lots: 199, lotsDone: 74, invalid: 8 });
  });

  it('closes the last partial lot only when the file is fully read', () => {
    const j = job({ processed: read(99_999, 98_430) });
    expect(fileProgress(j, 'sales').lotsDone).toBe(99);
    expect(fileProgress(j, 'bank').lotsDone).toBe(99);
    expect(
      fileProgress(job({ processed: read(100_000, 0) }), 'sales').lotsDone,
    ).toBe(100);
  });

  it('has no lots before the split fills the totals', () => {
    const j = job({ status: 'queued', totals: { sales: null, bank: null } });
    expect(overall(j)).toMatchObject({ known: false, lots: 0, total: 0 });
  });
});

describe('bars', () => {
  it('shares one scale: the larger file fills the width', () => {
    const b = bars(job({ processed: read(50_000, 49_215) }));
    expect(b.sales).toEqual({ track: 1, fill: 0.5 });
    expect(b.bank.track).toBeCloseTo(0.9843);
    expect(b.bank.fill).toBeCloseTo(0.5);
  });
  it('is empty when totals are unknown', () => {
    const b = bars(job({ totals: { sales: null, bank: null } }));
    expect(b.sales).toEqual({ track: 0, fill: 0 });
  });
});

describe('lotStates', () => {
  it('marks the next lot as current only while reading', () => {
    const p = { total: 3000, read: 1000, invalid: 0, lots: 3, lotsDone: 1 };
    expect(lotStates(p, true)).toEqual(['done', 'current', 'pending']);
    expect(lotStates(p, false)).toEqual(['done', 'pending', 'pending']);
  });
});

describe('stepStates', () => {
  it('follows the status', () => {
    expect(stepStates('queued')).toEqual([
      'done',
      'pending',
      'pending',
      'pending',
    ]);
    expect(stepStates('processing')).toEqual([
      'done',
      'current',
      'pending',
      'pending',
    ]);
    expect(stepStates('matching')).toEqual([
      'done',
      'done',
      'current',
      'pending',
    ]);
    expect(stepStates('reconciled')).toEqual(['done', 'done', 'done', 'done']);
  });
});

describe('activity', () => {
  const keys = (ms: { key: string }[]) => ms.map((m) => m.key);

  it('emits only what changed between two states', () => {
    const a = job({ status: 'queued', totals: { sales: null, bank: null } });
    const b = job({ status: 'splitting' });
    expect(keys(newMilestones(a, b))).toEqual(['split-sales', 'split-bank']);
    expect(newMilestones(b, b)).toEqual([]);
  });

  it('synthesizes the past from a first snapshot, in order', () => {
    const j = job({
      status: 'matching',
      processed: read(99_990, 98_430, { sales: 10, bank: 0 }),
    });
    expect(keys(newMilestones(null, j))).toEqual([
      'arrived',
      'split-sales',
      'invalid-sales',
      'read-sales',
      'split-bank',
      'read-bank',
      'matching',
    ]);
  });

  it('reports invalid rows once per file and the end states', () => {
    const a = job({ processed: read(1000, 0, { sales: 1, bank: 0 }) });
    const b = job({ processed: read(2000, 0, { sales: 4, bank: 0 }) });
    expect(newMilestones(a, b)).toEqual([]);
    expect(keys(milestones(job({ status: 'failed' })))).toContain('failed');
    expect(keys(milestones(job({ status: 'reconciled' })))).toContain(
      'reconciled',
    );
  });

  it('counts lots in the split text', () => {
    expect(milestones(job()).find((m) => m.key === 'split-bank')?.text).toBe(
      'Extrato dividido em 99 lotes.',
    );
  });
});

describe('formatElapsed', () => {
  it('shows tenths under a minute and minutes after', () => {
    expect(formatElapsed(0)).toBe('0,0 s');
    expect(formatElapsed(1_990)).toBe('1,9 s');
    expect(formatElapsed(59_999)).toBe('59,9 s');
    expect(formatElapsed(64_000)).toBe('1 min 4 s');
    expect(formatElapsed(-5)).toBe('0,0 s');
  });
});
