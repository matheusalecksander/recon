import { brands, modalities } from '@recon/core/domain';
import { expect, test } from 'vitest';
import { contractSchema } from '../../src/jobs/contract.ts';

const valid = () =>
  Object.fromEntries(
    brands.map((b) => [b, Object.fromEntries(modalities.map((m) => [m, 100]))]),
  );

test('accepts a full contract', () => {
  expect(contractSchema.safeParse(valid()).success).toBe(true);
});

test('rejects a missing combination', () => {
  const c = valid();
  delete (c.visa as Record<string, number>).debit;
  expect(contractSchema.safeParse(c).success).toBe(false);
});

test('rejects a missing brand and an unknown brand', () => {
  const missing = valid();
  delete missing.amex;
  expect(contractSchema.safeParse(missing).success).toBe(false);
  expect(
    contractSchema.safeParse({ ...valid(), diners: valid().visa }).success,
  ).toBe(false);
});

test.each([-1, 10_001, 1.5, '100'])('rejects bps %j', (bps) => {
  const c = valid();
  (c.elo as Record<string, unknown>).credit = bps;
  expect(contractSchema.safeParse(c).success).toBe(false);
});

test('accepts the 0 and 10000 bounds', () => {
  const c = valid();
  (c.elo as Record<string, number>).credit = 0;
  (c.elo as Record<string, number>).debit = 10_000;
  expect(contractSchema.safeParse(c).success).toBe(true);
});
