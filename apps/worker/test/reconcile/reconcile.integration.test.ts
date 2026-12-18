import { type Brand, checkFee, type Modality } from '@recon/core/domain';
import { loadConfig } from '@recon/core/infra';
import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { migrate } from '../../../api/src/infra/migrate.ts';
import { CONTRACT } from '../../../generator/src/generate.ts';
import { reconcileJob } from '../../src/reconcile/reconcile.ts';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const ALICE = '00000000-0000-4000-8000-00000000a11c';

beforeAll(() => migrate(config.DATABASE_URL));
afterAll(() => pool.end());

interface S {
  nsu: string;
  installment?: number;
  gross?: number;
  fee?: number;
  net?: number;
  due: string;
  brand?: Brand;
  modality?: Modality;
}
interface C {
  nsu: string;
  installment?: number;
  amount: number;
  date: string;
}

// Inserts an already ingested job with the given rows; line numbers follow the array order.
async function seed(sales: S[], credits: C[]) {
  const jobId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO jobs (id, owner_id, status, contract) VALUES ($1, $2, 'ingested', $3)`,
    [jobId, ALICE, CONTRACT],
  );
  await pool.query(
    `INSERT INTO sales SELECT * FROM jsonb_populate_recordset(NULL::sales, $1::jsonb)`,
    [
      JSON.stringify(
        sales.map((s, i) => {
          const gross = s.gross ?? 10000;
          const fee = s.fee ?? 249;
          return {
            job_id: jobId,
            line: i + 2,
            sale_date: '2026-01-01',
            nsu: s.nsu,
            authorization_code: '1',
            brand: s.brand ?? 'visa',
            modality: s.modality ?? 'credit',
            gross_cents: gross,
            fee_cents: fee,
            net_cents: s.net ?? gross - fee,
            installment: s.installment ?? 1,
            installments: 1,
            expected_payment_date: s.due,
            merchant_cnpj: '11222333000181',
          };
        }),
      ),
    ],
  );
  await pool.query(
    `INSERT INTO bank_credits SELECT * FROM jsonb_populate_recordset(NULL::bank_credits, $1::jsonb)`,
    [
      JSON.stringify(
        credits.map((c, i) => ({
          job_id: jobId,
          line: i + 2,
          date: c.date,
          description: 'CRED',
          nsu: c.nsu,
          installment: c.installment ?? 1,
          amount_cents: c.amount,
          balance_cents: 0,
        })),
      ),
    ],
  );
  return jobId;
}

test('pending, unexpected and the other types, by hand', async () => {
  const jobId = await seed(
    [
      { nsu: '1', due: '2026-06-01' }, // paid, correct
      { nsu: '2', due: '2026-06-10' }, // due before the cutoff, no credit
      { nsu: '3', due: '2026-07-15', net: 5000 }, // due after the cutoff: pending
      { nsu: '4', due: '2026-06-02' }, // credit is 1 cent off
      { nsu: '5', due: '2026-06-03' }, // credited twice
      { nsu: '6', due: '2026-06-04', fee: 251 }, // fee 1 cent over the tolerance
      { nsu: '7', due: '2026-06-30' }, // due exactly on the cutoff: missing
      { nsu: '8', due: '2026-06-05', fee: 300 }, // missing and fee above contract
      { nsu: '9', due: '2026-06-06', fee: 250 }, // within tolerance
      { nsu: '10', due: '2026-08-01', net: 777, fee: 400 }, // pending, but fee above contract
    ],
    [
      { nsu: '1', amount: 9751, date: '2026-06-01' },
      { nsu: '4', amount: 9750, date: '2026-06-02' },
      { nsu: '5', amount: 9751, date: '2026-06-03' },
      { nsu: '5', amount: 9751, date: '2026-06-03' },
      { nsu: '6', amount: 9749, date: '2026-06-04' },
      { nsu: '9', amount: 9750, date: '2026-06-06' },
      { nsu: '99', amount: 1234, date: '2026-06-30' }, // no sale: unexpected
    ],
  );
  await reconcileJob(pool, jobId);

  const { rows } = await pool.query(
    `SELECT type, nsu, sales_line, bank_line, expected_cents, actual_cents
     FROM discrepancies WHERE job_id = $1 ORDER BY type, nsu`,
    [jobId],
  );
  const n = (v: string | null) => (v === null ? null : Number(v));
  expect(
    rows.map((r) => [
      r.type,
      r.nsu,
      r.sales_line,
      r.bank_line,
      n(r.expected_cents),
      n(r.actual_cents),
    ]),
  ).toEqual([
    ['amount_mismatch', '4', 5, 3, 9751, 9750],
    ['duplicate_credit', '5', 6, 5, 9751, 9751], // the second credit (line 5) is the duplicate
    ['fee_above_contract', '10', 11, null, 249, 400],
    ['fee_above_contract', '6', 7, null, 249, 251],
    ['fee_above_contract', '8', 9, null, 249, 300],
    ['missing_credit', '2', 3, null, 9751, null],
    ['missing_credit', '7', 8, null, 9751, null],
    ['missing_credit', '8', 9, null, 9700, null],
    ['unexpected_credit', '99', null, 8, null, 1234],
  ]);

  const job = (await pool.query('SELECT * FROM jobs WHERE id = $1', [jobId]))
    .rows[0];
  expect(job.status).toBe('reconciled');
  expect(job.summary).toEqual({
    cutoffDate: '2026-06-30',
    discrepancies: {
      missing_credit: { count: 3, cents: 2 * 9751 + 9700 },
      amount_mismatch: { count: 1, cents: 1 },
      fee_above_contract: { count: 3, cents: 151 + 2 + 51 },
      duplicate_credit: { count: 1, cents: 9751 },
      unexpected_credit: { count: 1, cents: 1234 },
    },
    pending: { count: 2, cents: 5000 + 777 },
    period: { from: '2026-01-01', to: '2026-01-01' },
    // nsu 10 is pending (and over the fee): it counts as pending only.
    sales: { total: 10, matched: 3, pending: 2, mismatched: 5 },
    bank: { total: 7, matched: 5, mismatched: 2 },
    byBrand: {
      visa: { count: 8, cents: 2 * 9751 + 9700 + 1 + 204 + 9751 },
      unknown: { count: 1, cents: 1234 },
    },
    byDueDate: [
      { date: '2026-06-02', count: 1, cents: 1 },
      { date: '2026-06-03', count: 1, cents: 9751 },
      { date: '2026-06-04', count: 1, cents: 2 },
      { date: '2026-06-05', count: 2, cents: 9700 + 51 },
      { date: '2026-06-10', count: 1, cents: 9751 },
      { date: '2026-06-30', count: 2, cents: 9751 + 1234 },
      { date: '2026-08-01', count: 1, cents: 151 },
    ],
  });
});

test('without any credit nothing is overdue: everything is pending', async () => {
  const jobId = await seed([{ nsu: '1', due: '2026-01-02' }], []);
  await reconcileJob(pool, jobId);
  const job = (
    await pool.query('SELECT summary FROM jobs WHERE id = $1', [jobId])
  ).rows[0];
  expect(job.summary.cutoffDate).toBeNull();
  expect(job.summary.pending).toEqual({ count: 1, cents: 9751 });
  expect(job.summary.discrepancies.missing_credit.count).toBe(0);
  expect(job.summary.sales).toEqual({
    total: 1,
    matched: 0,
    pending: 1,
    mismatched: 0,
  });
  expect(job.summary.bank.total).toBe(0);
  expect(job.summary.byDueDate).toEqual([]);
});

test('the SQL fee rule agrees with checkFee at the edges', async () => {
  const sales: S[] = [];
  const grosses = [
    1, 2, 199, 200, 201, 5000, 99999, 100000, 1234567, 3_000_000_000,
  ];
  for (const gross of grosses)
    for (const brand of Object.keys(CONTRACT) as Brand[])
      for (const modality of Object.keys(CONTRACT[brand]) as Modality[]) {
        const bps = CONTRACT[brand][modality];
        const exact = Math.floor((gross * bps + 5000) / 10000);
        for (const delta of [-1, 0, 1, 2, 3]) {
          const fee = exact + delta;
          if (fee >= 0 && fee < gross)
            sales.push({
              nsu: String(sales.length),
              gross,
              fee,
              brand,
              modality,
              due: '2026-01-02',
            });
        }
      }
  const jobId = await seed(sales, []);
  await reconcileJob(pool, jobId);
  const flagged = new Set(
    (
      await pool.query(
        "SELECT nsu FROM discrepancies WHERE job_id = $1 AND type = 'fee_above_contract'",
        [jobId],
      )
    ).rows.map((r) => r.nsu),
  );
  const expected = sales.filter(
    (s) =>
      checkFee(
        {
          brand: s.brand as Brand,
          modality: s.modality as Modality,
          grossCents: s.gross as number,
          feeCents: s.fee as number,
        },
        CONTRACT,
      ).aboveContract,
  );
  expect(expected.length).toBeGreaterThan(100);
  expect(expected.length).toBeLessThan(sales.length);
  expect(flagged).toEqual(new Set(expected.map((s) => s.nsu)));
});

test('a job that is not ingested yet asks for redelivery; an unknown job is an error', async () => {
  const jobId = await seed([], []);
  await pool.query("UPDATE jobs SET status = 'processing' WHERE id = $1", [
    jobId,
  ]);
  await expect(reconcileJob(pool, jobId)).rejects.toThrow(/processing/);
  await expect(reconcileJob(pool, crypto.randomUUID())).rejects.toThrow(
    /does not exist/,
  );
});
