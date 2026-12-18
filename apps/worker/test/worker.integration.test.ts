import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { createS3, createSqs, loadConfig } from '@recon/core/infra';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { migrate } from '../../api/src/infra/migrate.ts';
import { CONTRACT, generate } from '../../generator/src/generate.ts';
import { ingestChunk } from '../src/ingest/ingest.ts';
import { DISCREPANCY_TYPES, reconcileJob } from '../src/reconcile/reconcile.ts';
import { redrive } from '../src/redrive/redrive.ts';
import { runWorker } from '../src/worker.ts';

const config = loadConfig();
const sqs = createSqs();
const s3 = createS3();
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const log = pino({ level: process.env.LOG ?? 'silent' });
const ALICE = '00000000-0000-4000-8000-00000000a11c';
const url: Record<string, string> = {};

const REASON_TEXT: Record<string, RegExp> = {
  invalid_cnpj: /merchant_cnpj/,
  impossible_date: /real date/,
  net_mismatch: /net_amount must equal/,
};

// Runs a worker until `done()` is true, then stops it and waits for it to finish.
async function withWorker(
  done: () => Promise<boolean>,
  extra: { visibilityTimeout?: number; ingest?: typeof ingestChunk } = {},
) {
  const ctl = new AbortController();
  const running = runWorker({
    sqs,
    s3,
    pool,
    config,
    log,
    signal: ctl.signal,
    waitSeconds: 1,
    ...extra,
  });
  try {
    await expect.poll(done, { timeout: 25_000, interval: 200 }).toBe(true);
  } finally {
    ctl.abort();
    await running;
  }
}

async function newJob(sales: number, seed: number) {
  const dir = await mkdtemp(join(tmpdir(), 'recon-'));
  const expected = await generate({
    sales,
    seed,
    out: dir,
    errorRate: 0.02,
    invalidRate: 0.03,
  });
  const jobId = crypto.randomUUID();
  const files: Record<string, string> = {};
  for (const f of ['sales', 'bank']) {
    const Key = `jobs/${jobId}/${f}.csv`;
    const body = await readFile(join(dir, `${f}.csv`));
    await s3.send(
      new PutObjectCommand({ Bucket: config.S3_BUCKET, Key, Body: body }),
    );
    files[f] = body.toString();
  }
  await pool.query(
    `INSERT INTO jobs (id, owner_id, status, contract, sales_key, bank_key, queued_at)
     VALUES ($1, $2, 'queued', $5, $3, $4, now())`,
    [
      jobId,
      ALICE,
      `jobs/${jobId}/sales.csv`,
      `jobs/${jobId}/bank.csv`,
      CONTRACT,
    ],
  );
  return { jobId, expected, files };
}

const dataLines = (csv: string) => csv.trimEnd().split('\n').length - 1;
const sendTo = (name: string, body: string) =>
  sqs.send(new SendMessageCommand({ QueueUrl: url[name], MessageBody: body }));
const getJob = async (id: string) =>
  (await pool.query('SELECT * FROM jobs WHERE id = $1', [id])).rows[0];
const count = async (table: string, id: string) =>
  Number(
    (await pool.query(`SELECT count(*) FROM ${table} WHERE job_id = $1`, [id]))
      .rows[0].count,
  );

async function expectIngested(
  jobId: string,
  files: Record<string, string>,
  expected: Awaited<ReturnType<typeof generate>>,
) {
  const job = await getJob(jobId);
  const nSales = dataLines(files.sales as string);
  const nBank = dataLines(files.bank as string);
  // The worker goes on to reconcile as soon as the job is ingested.
  expect(['ingested', 'matching', 'reconciled']).toContain(job.status);
  expect(job.ingested_at).not.toBeNull();
  expect([job.total_sales, job.total_bank]).toEqual([nSales, nBank]);
  const invalid = expected.invalidRows.length;
  expect([job.processed_sales, job.invalid_sales]).toEqual([
    nSales - invalid,
    invalid,
  ]);
  expect([job.processed_bank, job.invalid_bank]).toEqual([nBank, 0]);
  // Counters agree with what is really stored.
  expect(await count('sales', jobId)).toBe(nSales - invalid);
  expect(await count('bank_credits', jobId)).toBe(nBank);
  expect(await count('row_errors', jobId)).toBe(invalid);

  const errors = (
    await pool.query(
      'SELECT file, line, reason FROM row_errors WHERE job_id = $1 ORDER BY line',
      [jobId],
    )
  ).rows;
  expect(errors.map((e) => [`${e.file}.csv`, e.line])).toEqual(
    expected.invalidRows.map((r) => [r.file, r.line]),
  );
  for (const [i, r] of expected.invalidRows.entries()) {
    expect(errors[i]?.reason).toMatch(REASON_TEXT[r.reason] as RegExp);
  }
}

beforeAll(async () => {
  await migrate(config.DATABASE_URL);
  for (const name of [
    config.SQS_JOBS_QUEUE,
    config.SQS_CHUNKS_QUEUE,
    `${config.SQS_CHUNKS_QUEUE}-dlq`,
    `${config.SQS_JOBS_QUEUE}-dlq`,
  ]) {
    url[name] = (await sqs.send(new GetQueueUrlCommand({ QueueName: name })))
      .QueueUrl as string;
  }
});
beforeEach(async () => {
  for (const QueueUrl of Object.values(url)) {
    await sqs.send(new PurgeQueueCommand({ QueueUrl }));
  }
});
afterAll(async () => {
  await pool.end();
  s3.destroy();
  sqs.destroy();
});

test('ingests 3000 sales end to end and rejects exactly the planted invalid rows', async () => {
  const { jobId, expected, files } = await newJob(3000, 7);
  expect(expected.invalidRows.length).toBeGreaterThan(10);
  await sendTo(config.SQS_JOBS_QUEUE, JSON.stringify({ jobId }));
  await withWorker(async () => (await getJob(jobId)).ingested_at !== null);
  await expectIngested(jobId, files, expected);
}, 40_000);

test('a duplicated job message gives the same result', async () => {
  const { jobId, expected, files } = await newJob(2500, 8);
  // Both messages are received together, so two splitters run on the same job.
  for (let i = 0; i < 2; i++)
    await sendTo(config.SQS_JOBS_QUEUE, JSON.stringify({ jobId }));
  await withWorker(async () => (await getJob(jobId)).ingested_at !== null);
  await expectIngested(jobId, files, expected);
}, 40_000);

test('a redelivered batch adds no rows and no counts', async () => {
  const { jobId, files } = await newJob(200, 9);
  const lines = (files.sales as string).split('\n').slice(1, 101);
  // Totals are left unset, so the job stays in processing.
  await pool.query("UPDATE jobs SET status = 'processing' WHERE id = $1", [
    jobId,
  ]);
  const chunk = { jobId, file: 'sales' as const, firstLine: 2, lines };
  await ingestChunk(pool, chunk, async () => {});
  const after1 = await getJob(jobId);
  await ingestChunk(pool, chunk, async () => {});
  const after2 = await getJob(jobId);
  expect(after1.processed_sales + after1.invalid_sales).toBe(100);
  expect(after2).toEqual(after1);
  expect(
    (await count('sales', jobId)) + (await count('row_errors', jobId)),
  ).toBe(100);
});

test('a job with a wrong header fails with a reason', async () => {
  const { jobId } = await newJob(50, 10);
  await s3.send(
    new PutObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: `jobs/${jobId}/bank.csv`,
      Body: 'wrong;header\n1;2\n',
    }),
  );
  await sendTo(config.SQS_JOBS_QUEUE, JSON.stringify({ jobId }));
  await withWorker(async () => (await getJob(jobId)).status === 'failed');
  expect((await getJob(jobId)).failure_reason).toMatch(
    /bank\.csv: unexpected header/,
  );
});

test('a malformed message ends in the dead-letter queue and the worker keeps working', async () => {
  await sendTo(config.SQS_CHUNKS_QUEUE, '{not json');
  const { jobId, expected, files } = await newJob(300, 11);
  await sendTo(config.SQS_JOBS_QUEUE, JSON.stringify({ jobId }));
  let dead: string | undefined;
  await withWorker(
    async () => {
      const { Messages = [] } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: url[`${config.SQS_CHUNKS_QUEUE}-dlq`],
          WaitTimeSeconds: 1,
        }),
      );
      dead ??= Messages[0]?.Body;
      return dead !== undefined && (await getJob(jobId)).ingested_at !== null;
    },
    { visibilityTimeout: 1 },
  );
  expect(dead).toBe('{not json');
  await expectIngested(jobId, files, expected);
}, 40_000);

const keysOf = (ds: { type: string; nsu: string; installment: number }[]) =>
  ds.map((d) => `${d.type} ${d.nsu}-${d.installment}`).sort();
const findings = async (jobId: string) =>
  (
    await pool.query(
      'SELECT type, nsu, installment FROM discrepancies WHERE job_id = $1',
      [jobId],
    )
  ).rows;

test('reconciles 3000 sales end to end: discrepancies equal the answer key', async () => {
  const { jobId, expected } = await newJob(3000, 12);
  await sendTo(config.SQS_JOBS_QUEUE, JSON.stringify({ jobId }));
  await withWorker(async () => (await getJob(jobId)).status === 'reconciled');

  const job = await getJob(jobId);
  expect(job.reconciled_at).not.toBeNull();
  expect(keysOf(await findings(jobId))).toEqual(keysOf(expected.divergences));
  expect(expected.divergences.length).toBeGreaterThan(30);
  expect(expected.pending.count).toBeGreaterThan(0);

  const { summary } = job;
  expect(summary.cutoffDate).toBe(expected.cutoffDate);
  expect(summary.pending).toEqual(expected.pending);
  for (const t of DISCREPANCY_TYPES) {
    expect(summary.discrepancies[t].count).toBe(
      t === 'unexpected_credit' ? 0 : expected.counts[t],
    );
  }
  // Breakdowns against the key and the internal invariants.
  const sum = (xs: { count: number; cents: number }[], k: 'count' | 'cents') =>
    xs.reduce((a, x) => a + x[k], 0);
  const byType = Object.values(summary.discrepancies) as {
    count: number;
    cents: number;
  }[];
  for (const k of ['count', 'cents'] as const) {
    expect(sum(Object.values(summary.byBrand), k)).toBe(sum(byType, k));
    expect(sum(summary.byDueDate, k)).toBe(sum(byType, k));
  }
  const saleKeys = new Set(
    expected.divergences
      .filter((d) => d.type !== 'duplicate_credit')
      .map((d) => `${d.nsu}/${d.installment}`),
  );
  expect(summary.sales.pending).toBe(expected.pending.count);
  expect(summary.sales.mismatched + summary.sales.pending).toBeGreaterThan(0);
  expect(
    summary.sales.matched + summary.sales.pending + summary.sales.mismatched,
  ).toBe(summary.sales.total);
  expect(summary.bank.matched + summary.bank.mismatched).toBe(
    summary.bank.total,
  );
  expect(summary.bank.mismatched).toBe(expected.counts.duplicate_credit);
  // Fee-only rows still pending are excluded from "mismatched", so the key is an upper bound.
  expect(summary.sales.mismatched).toBeLessThanOrEqual(saleKeys.size);
  expect(summary.period.from <= summary.period.to).toBe(true);
  // Cents of missing credits = net value of the planted sales.
  const owed = await pool.query(
    `SELECT COALESCE(sum(net_cents), 0) AS cents FROM sales s
     WHERE job_id = $1 AND EXISTS (SELECT 1 FROM discrepancies d WHERE d.job_id = $1
       AND d.type = 'missing_credit' AND d.sales_line = s.line)`,
    [jobId],
  );
  expect(summary.discrepancies.missing_credit.cents).toBe(
    Number(owed.rows[0].cents),
  );
}, 40_000);

test('redelivered reconcile messages change nothing', async () => {
  const { jobId } = await newJob(800, 13);
  await sendTo(config.SQS_JOBS_QUEUE, JSON.stringify({ jobId }));
  await withWorker(async () => (await getJob(jobId)).status === 'reconciled');
  const before = { job: await getJob(jobId), found: await findings(jobId) };

  for (let i = 0; i < 2; i++)
    await sendTo(
      config.SQS_JOBS_QUEUE,
      JSON.stringify({ jobId, step: 'reconcile' }),
    );
  await withWorker(async () => {
    const { Attributes } = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: url[config.SQS_JOBS_QUEUE],
        AttributeNames: [
          'ApproximateNumberOfMessages',
          'ApproximateNumberOfMessagesNotVisible',
        ],
      }),
    );
    return Object.values(Attributes ?? {}).every((n) => n === '0');
  });
  expect(await getJob(jobId)).toEqual(before.job);
  expect(await findings(jobId)).toEqual(before.found);

  // A run found in `matching` (left by a crashed older run) is redone without duplicates.
  await pool.query("UPDATE jobs SET status = 'matching' WHERE id = $1", [
    jobId,
  ]);
  await reconcileJob(pool, jobId);
  const after = await getJob(jobId);
  expect(after.status).toBe('reconciled');
  expect(after.summary).toEqual(before.job.summary);
  expect(keysOf(await findings(jobId))).toEqual(keysOf(before.found));
  expect(await count('discrepancies', jobId)).toBe(before.found.length);
}, 40_000);

const depth = async (name: string) =>
  Number(
    (
      await sqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: url[name],
          AttributeNames: ['ApproximateNumberOfMessages'],
        }),
      )
    ).Attributes?.ApproximateNumberOfMessages,
  );

// A long poll cut on the client stays open on the server until its wait ends and takes the
// next message, which then stays invisible for the whole visibility timeout.
test('a stopped worker leaves no long poll open to swallow the next message', async () => {
  const ctl = new AbortController();
  const running = runWorker({
    sqs,
    s3,
    pool,
    config,
    log,
    signal: ctl.signal,
    waitSeconds: 2,
  });
  await new Promise((r) => setTimeout(r, 500)); // both loops are inside a long poll
  ctl.abort();
  await running;
  await sendTo(config.SQS_JOBS_QUEUE, 'sent after the worker stopped');
  const { Messages = [] } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: url[config.SQS_JOBS_QUEUE],
      WaitTimeSeconds: 3,
    }),
  );
  expect(Messages.map((m) => m.Body)).toEqual([
    'sent after the worker stopped',
  ]);
});

test('a job left in splitting by a crashed splitter is finished by a redelivered message', async () => {
  const { jobId, expected } = await newJob(300, 14);
  await pool.query("UPDATE jobs SET status = 'splitting' WHERE id = $1", [
    jobId,
  ]);
  await sendTo(config.SQS_JOBS_QUEUE, JSON.stringify({ jobId }));
  await withWorker(async () => (await getJob(jobId)).status === 'reconciled');
  expect((await getJob(jobId)).summary.pending).toEqual(expected.pending);
}, 40_000);

test('redrive moves up to --max messages back, reports the jobs, and keeps malformed ones', async () => {
  const dlq = `${config.SQS_JOBS_QUEUE}-dlq`;
  const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
  for (const body of [{ jobId: a }, { jobId: b, step: 'reconcile' }])
    await sendTo(dlq, JSON.stringify(body));
  await sendTo(dlq, '{not json');

  const first = await redrive(sqs, config.SQS_JOBS_QUEUE, 2);
  expect(first.moved).toBe(2);
  const rest = await redrive(sqs, config.SQS_JOBS_QUEUE);
  expect(rest.moved).toBe(1);
  expect([...first.jobIds, ...rest.jobIds].sort()).toEqual([a, b].sort());
  expect(await depth(dlq)).toBe(0);
  expect(await depth(config.SQS_JOBS_QUEUE)).toBe(3);
}, 30_000);

test('a batch that fails on every attempt lands in the dead-letter queue and redrive completes the job', async () => {
  const { jobId, expected } = await newJob(3000, 15);
  await sendTo(config.SQS_JOBS_QUEUE, JSON.stringify({ jobId }));

  // The fault: the first sales batch always fails, as a bug or an outage would.
  const faulty: typeof ingestChunk = (p, chunk, cb) => {
    if (chunk.file === 'sales' && chunk.firstLine === 2)
      throw new Error('injected fault');
    return ingestChunk(p, chunk, cb);
  };
  const dlq = `${config.SQS_CHUNKS_QUEUE}-dlq`;
  await withWorker(async () => (await depth(dlq)) === 1, {
    visibilityTimeout: 1,
    ingest: faulty,
  });
  // Everything else was stored, but the job cannot be ingested without the failed batch.
  const stuck = await getJob(jobId);
  expect(stuck.status).toBe('processing');
  expect(stuck.processed_sales + stuck.invalid_sales).toBeLessThan(
    stuck.total_sales,
  );

  const r = await redrive(sqs, config.SQS_CHUNKS_QUEUE);
  expect(r).toEqual({ moved: 1, jobIds: [jobId] });
  await withWorker(async () => (await getJob(jobId)).status === 'reconciled');

  const job = await getJob(jobId);
  expect(keysOf(await findings(jobId))).toEqual(keysOf(expected.divergences));
  expect(job.summary.pending).toEqual(expected.pending);
  for (const t of DISCREPANCY_TYPES) {
    expect(job.summary.discrepancies[t].count).toBe(
      t === 'unexpected_credit' ? 0 : expected.counts[t],
    );
  }
}, 60_000);
