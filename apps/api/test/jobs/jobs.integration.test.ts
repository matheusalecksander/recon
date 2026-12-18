import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { createSqs, loadConfig } from '@recon/core/infra';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { CONTRACT } from '../../../generator/src/generate.ts';
import { buildApp } from '../../src/app.ts';
import { migrate } from '../../src/infra/migrate.ts';

const config = loadConfig();
const app = buildApp(config);
const sqs = createSqs();
const alice = { authorization: 'Bearer alice-dev-token' };
const bob = { authorization: 'Bearer bob-dev-token' };
let queueUrl: string;

// Receives and deletes everything on the queue; returns the bodies.
async function drain(): Promise<string[]> {
  const bodies: string[] = [];
  for (;;) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
      }),
    );
    if (!Messages.length) return bodies;
    for (const m of Messages) {
      bodies.push(m.Body as string);
      await sqs.send(
        new DeleteMessageCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: m.ReceiptHandle,
        }),
      );
    }
  }
}

const put = (url: string, body: string) => fetch(url, { method: 'PUT', body });

async function createJob() {
  const res = await app.inject({
    method: 'POST',
    url: '/jobs',
    headers: alice,
    payload: { contract: CONTRACT },
  });
  expect(res.statusCode).toBe(201);
  return res.json();
}

beforeAll(async () => {
  await migrate(config.DATABASE_URL);
  const q = await sqs.send(
    new GetQueueUrlCommand({ QueueName: config.SQS_JOBS_QUEUE }),
  );
  queueUrl = q.QueueUrl as string;
});
beforeEach(async () => {
  await drain();
});
afterAll(async () => {
  await app.close();
  sqs.destroy();
});

test('upload flow: create, PUT both files, start once, start again is a no-op', async () => {
  const job = await createJob();
  expect(job.status).toBe('awaiting_upload');
  expect(job.uploads.sales.key).toBe(`jobs/${job.id}/sales.csv`);
  expect((await put(job.uploads.sales.url, 'a;b\n')).ok).toBe(true);
  expect((await put(job.uploads.bank.url, 'a;b\n')).ok).toBe(true);

  const [first, second] = await Promise.all(
    [1, 2].map(() =>
      app.inject({
        method: 'POST',
        url: `/jobs/${job.id}/start`,
        headers: alice,
      }),
    ),
  );
  expect(first?.statusCode).toBe(200);
  expect(second?.statusCode).toBe(200);
  expect(first?.json().status).toBe('queued');
  expect(second?.json().status).toBe('queued');
  expect(await drain()).toEqual([JSON.stringify({ jobId: job.id })]);

  const again = await app.inject({
    method: 'POST',
    url: `/jobs/${job.id}/start`,
    headers: alice,
  });
  expect(again.statusCode).toBe(200);
  expect(await drain()).toEqual([]);

  const get = await app.inject({ url: `/jobs/${job.id}`, headers: alice });
  expect(get.json()).toMatchObject({
    id: job.id,
    status: 'queued',
    totals: { sales: null, bank: null },
    processed: { sales: 0, bank: 0, invalid: { sales: 0, bank: 0 } },
  });
  expect(get.json().queuedAt).not.toBeNull();
});

test('start without the files returns 409 naming the missing one', async () => {
  const job = await createJob();
  await put(job.uploads.sales.url, 'a;b\n');
  const res = await app.inject({
    method: 'POST',
    url: `/jobs/${job.id}/start`,
    headers: alice,
  });
  expect(res.statusCode).toBe(409);
  expect(res.json().file).toBe('bank');
  expect(await drain()).toEqual([]);
});

test("another user gets 404 and cannot start someone else's job", async () => {
  const job = await createJob();
  for (const [method, url] of [
    ['GET', `/jobs/${job.id}`],
    ['POST', `/jobs/${job.id}/start`],
  ] as const) {
    const res = await app.inject({ method, url, headers: bob });
    expect(res.statusCode).toBe(404);
  }
});

test('requires a valid token', async () => {
  for (const headers of [{}, { authorization: 'Bearer nope' }]) {
    const res = await app.inject({ url: '/jobs/x', headers });
    expect(res.statusCode).toBe(401);
  }
  const res = await app.inject({ method: 'POST', url: '/jobs', payload: {} });
  expect(res.statusCode).toBe(401);
});

test('rejects an invalid contract with 400', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/jobs',
    headers: alice,
    payload: { contract: { visa: { debit: 1 } } },
  });
  expect(res.statusCode).toBe(400);
});

test('lists discrepancies with cursor pagination, a type filter and owner isolation', async () => {
  const job = await createJob();
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  try {
    await pool.query(
      `INSERT INTO discrepancies (job_id, type, nsu, installment, sales_line, bank_line, expected_cents, actual_cents)
       SELECT $1, CASE WHEN n % 3 = 0 THEN 'missing_credit' ELSE 'amount_mismatch' END,
              lpad(n::text, 6, '0'), 1, n + 1, n + 1, 100, 101
       FROM generate_series(1, 25) n`,
      [job.id],
    );
  } finally {
    await pool.end();
  }
  const get = (qs: string, headers = alice) =>
    app.inject({ url: `/jobs/${job.id}/discrepancies${qs}`, headers });

  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const res = await get(`?limit=10${cursor ? `&cursor=${cursor}` : ''}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    seen.push(...body.items.map((i: { nsu: string }) => i.nsu));
    cursor = body.nextCursor;
    pages++;
  } while (cursor);
  expect(pages).toBe(3);
  expect(seen).toEqual(
    Array.from({ length: 25 }, (_, i) => String(i + 1).padStart(6, '0')),
  );

  const filtered = (await get('?type=missing_credit&limit=500')).json();
  expect(filtered.items).toHaveLength(8);
  expect(filtered.nextCursor).toBeNull();
  expect(filtered.items[0]).toMatchObject({
    type: 'missing_credit',
    nsu: '000003',
    installment: 1,
    expectedCents: 100,
    actualCents: 101,
  });

  expect((await get('?limit=501')).statusCode).toBe(400);
  expect((await get('?type=nope')).statusCode).toBe(400);
  expect((await get('', bob)).statusCode).toBe(404);
  const detail = (
    await app.inject({ url: `/jobs/${job.id}`, headers: alice })
  ).json();
  expect(detail).toMatchObject({ summary: null, reconciledAt: null });
});

test('downloads the discrepancy report as a streamed CSV', async () => {
  const job = await createJob();
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  try {
    // Enough rows for several export pages (5,000 each); sales exist for the odd lines only.
    await pool.query(
      `INSERT INTO sales (job_id, line, sale_date, nsu, authorization_code, brand, modality,
         gross_cents, fee_cents, net_cents, installment, installments, expected_payment_date, merchant_cnpj)
       SELECT $1, n + 1, '2026-05-01', lpad(n::text, 6, '0'), '1', 'visa', 'credit',
              110, 10, 100, 1, 1, '2026-05-31', '11444777000161'
       FROM generate_series(1, 12000, 2) n`,
      [job.id],
    );
    await pool.query(
      `INSERT INTO discrepancies (job_id, type, nsu, installment, sales_line, bank_line, expected_cents, actual_cents)
       SELECT $1, CASE WHEN n % 3 = 0 THEN 'missing_credit' ELSE 'amount_mismatch' END,
              lpad(n::text, 6, '0'), 1, n + 1, n + 1, 100, CASE WHEN n % 3 = 0 THEN NULL ELSE 90 END
       FROM generate_series(1, 12000) n`,
      [job.id],
    );
    const url = `/jobs/${job.id}/discrepancies.csv`;
    expect((await app.inject({ url, headers: alice })).statusCode).toBe(409);
    expect((await app.inject({ url, headers: alice })).json()).toEqual({
      error: 'not_reconciled',
    });
    await pool.query("UPDATE jobs SET status = 'reconciled' WHERE id = $1", [
      job.id,
    ]);

    const res = await app.inject({ url, headers: alice });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="recon-${job.id}-discrepancies.csv"`,
    );
    const lines = res.body.trimEnd().split('\n');
    expect(lines[0]).toBe(
      'type;nsu;installment;sales_line;bank_line;sale_date;brand;modality;expected_payment_date;expected_amount;actual_amount;difference',
    );
    // The JSON route is the reference for the row count.
    let jsonTotal = 0;
    let cursor: string | null = null;
    do {
      const page: { items: unknown[]; nextCursor: string | null } = (
        await app.inject({
          url: `/jobs/${job.id}/discrepancies?limit=500${cursor ? `&cursor=${cursor}` : ''}`,
          headers: alice,
        })
      ).json();
      jsonTotal += page.items.length;
      cursor = page.nextCursor;
    } while (cursor);
    expect(lines.length - 1).toBe(jsonTotal);
    expect(lines).toHaveLength(12001); // header + 12,000 rows, across three pages
    expect(lines[1]).toBe(
      'amount_mismatch;000001;1;2;2;2026-05-01;visa;credit;2026-05-31;1,00;0,90;-0,10',
    );
    // No sale on odd lines, so the sales columns stay empty.
    expect(lines[2]).toBe('amount_mismatch;000002;1;3;3;;;;;1,00;0,90;-0,10');

    const filtered = await app.inject({
      url: `${url}?type=missing_credit`,
      headers: alice,
    });
    const fl = filtered.body.trimEnd().split('\n');
    expect(fl).toHaveLength(4001);
    expect(fl.slice(1).every((l) => l.startsWith('missing_credit;'))).toBe(
      true,
    );
    expect(
      (await app.inject({ url: `${url}?type=nope`, headers: alice }))
        .statusCode,
    ).toBe(400);
    expect((await app.inject({ url, headers: bob })).statusCode).toBe(404);
  } finally {
    await pool.end();
  }
}, 40_000);

test('lists only the caller jobs, newest first, with the contract', async () => {
  const first = await createJob();
  const second = await createJob();
  const mine = (
    await app.inject({ url: '/jobs?limit=2', headers: alice })
  ).json();
  expect(mine.items.map((j: { id: string }) => j.id)).toEqual([
    second.id,
    first.id,
  ]);
  expect(mine.items[0].contract).toEqual(CONTRACT);
  expect(
    (await app.inject({ url: '/jobs?limit=1', headers: alice })).json().items,
  ).toHaveLength(1);
  const theirs = (await app.inject({ url: '/jobs', headers: bob })).json();
  const ids = theirs.items.map((j: { id: string }) => j.id);
  expect(ids).not.toContain(first.id);
  expect(ids).not.toContain(second.id);
  for (const qs of ['limit=0', 'limit=101', 'limit=x'])
    expect(
      (await app.inject({ url: `/jobs?${qs}`, headers: alice })).statusCode,
    ).toBe(400);
});

test('discrepancies carry the sale fields and filter by nsu', async () => {
  const job = await createJob();
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  try {
    await pool.query(
      `INSERT INTO sales (job_id, line, sale_date, nsu, authorization_code, brand, modality,
         gross_cents, fee_cents, net_cents, installment, installments, expected_payment_date, merchant_cnpj)
       VALUES ($1, 2, '2026-01-05', '111', '1', 'visa', 'credit', 10000, 249, 9751, 1, 1, '2026-02-04', '11222333000181')`,
      [job.id],
    );
    await pool.query(
      `INSERT INTO discrepancies (job_id, type, nsu, installment, sales_line, bank_line, expected_cents, actual_cents)
       VALUES ($1, 'missing_credit', '111', 1, 2, NULL, 9751, NULL),
              ($1, 'unexpected_credit', '222', 1, NULL, 3, NULL, 500),
              ($1, 'unexpected_credit', '111', 2, NULL, 4, NULL, 700)`,
      [job.id],
    );
  } finally {
    await pool.end();
  }
  const get = (qs: string) =>
    app.inject({ url: `/jobs/${job.id}/discrepancies${qs}`, headers: alice });
  const all = (await get('')).json().items;
  expect(all[0]).toMatchObject({
    saleDate: '2026-01-05',
    brand: 'visa',
    modality: 'credit',
    expectedPaymentDate: '2026-02-04',
  });
  expect(all[1]).toMatchObject({
    saleDate: null,
    brand: null,
    expectedPaymentDate: null,
  });
  const byNsu = (await get('?nsu=111')).json().items;
  expect(byNsu.map((i: { type: string }) => i.type)).toEqual([
    'missing_credit',
    'unexpected_credit',
  ]);
  expect(
    (await get('?nsu=111&type=unexpected_credit')).json().items,
  ).toHaveLength(1);
  const page = (await get('?nsu=111&limit=1')).json();
  expect(page.items).toHaveLength(1);
  expect(
    (await get(`?nsu=111&limit=1&cursor=${page.nextCursor}`)).json().items[0]
      .type,
  ).toBe('unexpected_credit');
  expect((await get('?nsu=abc')).statusCode).toBe(400);
});
