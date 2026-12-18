import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Contract,
  checkFee,
  parseBankRow,
  parseSaleRow,
} from '@recon/core/domain';
import { afterAll, describe, expect, it } from 'vitest';
import { generate } from '../src/generate.ts';

const dirs: string[] = [];
async function run(sales: number, seed: number) {
  const out = await mkdtemp(join(tmpdir(), 'recon-gen-'));
  dirs.push(out);
  const expected = await generate({
    sales,
    seed,
    out,
    errorRate: 0.02,
    invalidRate: 0.01,
  });
  const read = (f: string) => readFile(join(out, f), 'utf8');
  return {
    expected,
    sales: await read('sales.csv'),
    bank: await read('bank.csv'),
    contract: await read('contract.json'),
    expectedJson: await read('expected.json'),
  };
}
afterAll(() =>
  Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))),
);

const rows = (text: string) =>
  text
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((l) => l.split(';'));

describe('generator', () => {
  it('is deterministic for the same seed and differs for another', async () => {
    const [a, b, c] = await Promise.all([
      run(500, 7),
      run(500, 7),
      run(500, 8),
    ]);
    expect(b).toEqual({ ...a, expected: b.expected }); // all files byte-identical
    expect(c.sales).not.toBe(a.sales);
  });

  it('produces files the core parsers agree with the answer key on', async () => {
    const { expected, sales, bank, contract } = await run(2000, 42);
    const saleLines = rows(sales);
    expect(saleLines).toHaveLength(2000);

    const parsed = saleLines.map((f, i) => parseSaleRow(f, i + 2));
    const invalid = parsed.filter((r) => !r.ok).map((r) => (r.ok ? 0 : r.line));
    expect(invalid.sort((x, y) => x - y)).toEqual(
      expected.invalidRows.map((r) => r.line),
    );
    expect(invalid.length).toBeGreaterThan(0);

    const valid = parsed.flatMap((r) => (r.ok ? [r.value] : []));
    const bankParsed = rows(bank).map((f, i) => parseBankRow(f, i + 2));
    const credits = bankParsed.flatMap((r) => {
      expect(r.ok).toBe(true);
      return r.ok ? [r.value] : [];
    });

    // Fee check flags exactly the planted rows.
    const c = JSON.parse(contract) as Contract;
    const flagged = valid
      .filter((v) => checkFee(v, c).aboveContract)
      .map((v) => `${v.nsu}-${v.installment}`);
    const planted = (t: string) =>
      expected.divergences
        .filter((d) => d.type === t)
        .map((d) => `${d.nsu}-${d.installment}`);
    expect(flagged.sort()).toEqual(planted('fee_above_contract').sort());

    // Credits per document: missing -> 0, duplicate -> 2, amount mismatch -> differs from net.
    const byDoc = new Map<string, typeof credits>();
    for (const x of credits) {
      const k = `${x.nsu}-${x.installment}`;
      byDoc.set(k, [...(byDoc.get(k) ?? []), x]);
    }
    for (const d of planted('missing_credit'))
      expect(byDoc.get(d)).toBeUndefined();
    for (const d of planted('duplicate_credit'))
      expect(byDoc.get(d)).toHaveLength(2);
    // Rows without credit are either planted (due by the cutoff) or pending (due after it).
    const cutoff =
      credits
        .map((x) => x.date)
        .sort()
        .at(-1) ?? '';
    expect(expected.cutoffDate).toBe(cutoff);
    let pending = { count: 0, cents: 0 };
    for (const v of valid) {
      const k = `${v.nsu}-${v.installment}`;
      const got = byDoc.get(k)?.[0]?.amountCents;
      if (got === undefined) {
        if (v.expectedPaymentDate > cutoff) {
          pending = {
            count: pending.count + 1,
            cents: pending.cents + v.netCents,
          };
        } else expect(planted('missing_credit')).toContain(k);
      } else if (planted('amount_mismatch').includes(k))
        expect(got).not.toBe(v.netCents);
      else expect(got).toBe(v.netCents);
    }
    expect(pending).toEqual(expected.pending);
    expect(pending.count).toBeGreaterThan(0);

    // Statement is in date order and the running balance adds up.
    let balance = 0;
    let prev = '';
    for (const x of credits) {
      balance += x.amountCents;
      expect(x.balanceCents).toBe(balance);
      expect(x.date >= prev).toBe(true);
      prev = x.date;
    }
  });

  it('counts match the lists', async () => {
    const { expected } = await run(1000, 1);
    const c = expected.counts;
    expect(
      (c.missing_credit ?? 0) +
        (c.amount_mismatch ?? 0) +
        (c.fee_above_contract ?? 0) +
        (c.duplicate_credit ?? 0),
    ).toBe(expected.divergences.length);
    expect(
      (c.invalid_cnpj ?? 0) + (c.impossible_date ?? 0) + (c.net_mismatch ?? 0),
    ).toBe(expected.invalidRows.length);
  });
});
