import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GetQueueUrlCommand, PurgeQueueCommand } from '@aws-sdk/client-sqs';
import { createS3, createSqs, loadConfig } from '@recon/core/infra';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { CONTRACT, generate } from '../../../generator/src/generate.ts';
import { runWorker } from '../../../worker/src/worker.ts';
import { buildApp } from '../../src/app.ts';
import { migrate } from '../../src/infra/migrate.ts';

const config = loadConfig();
const app = buildApp(config, { wsAuthTimeoutMs: 300 });
const sqs = createSqs();
const s3 = createS3();
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const log = pino({ level: 'silent' });
const alice = { authorization: 'Bearer alice-dev-token' };
let wsUrl: string;

interface Progress {
  id: string;
  status: string;
  totals: { sales: number | null; bank: number | null };
  processed: {
    sales: number;
    bank: number;
    invalid: { sales: number; bank: number };
  };
}
// Typed as if every field were present: each test only reads the ones its message type has.
type Message = Progress & {
  type: string;
  ownerId?: string;
  job: Progress & { summary?: unknown };
};

beforeAll(async () => {
  await migrate(config.DATABASE_URL);
  await app.listen({ port: 0, host: '127.0.0.1' });
  wsUrl = `ws://127.0.0.1:${(app.server.address() as { port: number }).port}`;
});
beforeEach(async () => {
  for (const QueueName of [config.SQS_JOBS_QUEUE, config.SQS_CHUNKS_QUEUE]) {
    const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }));
    await sqs.send(new PurgeQueueCommand({ QueueUrl }));
  }
});
afterAll(async () => {
  await app.close();
  await pool.end();
  s3.destroy();
  sqs.destroy();
});

// Opens the events socket, optionally sends the first message, and records everything.
function watch(jobId: string, first?: unknown) {
  const ws = new WebSocket(`${wsUrl}/jobs/${jobId}/events`);
  const messages: Message[] = [];
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener('close', (e) => resolve(e.code));
  });
  ws.addEventListener('message', (e) => messages.push(JSON.parse(e.data)));
  ws.addEventListener('open', () => {
    if (first !== undefined) ws.send(JSON.stringify(first));
  });
  return { messages, closed };
}

async function createJob(sales: number, seed: number) {
  const dir = await mkdtemp(join(tmpdir(), 'recon-'));
  await generate({
    sales,
    seed,
    out: dir,
    errorRate: 0.02,
    invalidRate: 0.03,
  });
  const res = await app.inject({
    method: 'POST',
    url: '/jobs',
    headers: alice,
    payload: { contract: CONTRACT },
  });
  const job = res.json();
  for (const f of ['sales', 'bank'] as const) {
    const put = await fetch(job.uploads[f].url, {
      method: 'PUT',
      body: await readFile(join(dir, `${f}.csv`)),
    });
    expect(put.ok).toBe(true);
  }
  return job.id as string;
}

const start = (id: string) =>
  app.inject({ method: 'POST', url: `/jobs/${id}/start`, headers: alice });

async function runWorkerUntil(done: Promise<unknown>) {
  const ctl = new AbortController();
  const running = runWorker({
    sqs,
    s3,
    pool,
    config,
    log,
    signal: ctl.signal,
    waitSeconds: 1,
  });
  try {
    await done;
  } finally {
    ctl.abort();
    await running;
    // An aborted long poll can still be open server side and swallow the next test's message.
    await new Promise((r) => setTimeout(r, 1200));
  }
}

test('the owner sees snapshot, growing progress and reconciled, then a normal close', async () => {
  const id = await createJob(3000, 21);
  const ws = watch(id, { token: 'alice-dev-token' });
  await expect.poll(() => ws.messages.length).toBeGreaterThan(0);
  await start(id);
  await runWorkerUntil(ws.closed);

  expect(await ws.closed).toBe(1000);
  const [snapshot, ...events] = ws.messages as [Message, ...Message[]];
  expect(snapshot.type).toBe('snapshot');
  expect(snapshot.job.id).toBe(id);
  expect(events.every((e) => e.type === 'progress' && e.id === id)).toBe(true);
  expect(events.some((e) => 'ownerId' in e)).toBe(false);
  expect(events.at(-1)?.status).toBe('reconciled');
  const statuses = new Set(events.map((e) => e.status));
  expect(statuses).toContain('processing');
  expect(statuses).toContain('ingested');

  // Status never goes back; counters never shrink.
  const order = [
    'awaiting_upload',
    'queued',
    'splitting',
    'processing',
    'ingested',
    'matching',
    'reconciled',
  ];
  const sum = (j: Progress) =>
    (j.totals.sales ?? 0) +
    (j.totals.bank ?? 0) +
    j.processed.sales +
    j.processed.bank +
    j.processed.invalid.sales +
    j.processed.invalid.bank;
  const all: Progress[] = [snapshot.job, ...events];
  for (const [i, cur] of all.entries()) {
    const prev = all[i - 1];
    if (!prev) continue;
    expect(order.indexOf(cur.status)).toBeGreaterThanOrEqual(
      order.indexOf(prev.status),
    );
    expect(sum(cur)).toBeGreaterThanOrEqual(sum(prev));
  }
  const final = events.at(-1) as Message;
  expect(final.processed.sales + final.processed.invalid.sales).toBe(
    final.totals.sales,
  );
}, 60_000);

test('a socket opened after the job finished gets the snapshot and closes', async () => {
  const id = await createJob(300, 22);
  await start(id);
  await runWorkerUntil(
    expect
      .poll(
        async () => {
          const res = await app.inject({
            url: `/jobs/${id}`,
            headers: alice,
          });
          return res.json().status;
        },
        { timeout: 30_000 },
      )
      .toBe('reconciled'),
  );
  const ws = watch(id, { token: 'alice-dev-token' });
  expect(await ws.closed).toBe(1000);
  expect(ws.messages).toHaveLength(1);
  expect(ws.messages[0]?.type).toBe('snapshot');
  expect(ws.messages[0]?.job.status).toBe('reconciled');
  expect(ws.messages[0]?.job.summary).toBeDefined();
}, 60_000);

test("someone else's job and an unknown job are both 4404", async () => {
  const id = await createJob(10, 23);
  expect(await watch(id, { token: 'bob-dev-token' }).closed).toBe(4404);
  expect(
    await watch(crypto.randomUUID(), { token: 'alice-dev-token' }).closed,
  ).toBe(4404);
  expect(await watch('not-a-uuid', { token: 'alice-dev-token' }).closed).toBe(
    4404,
  );
});

test('bad token, malformed first message and silence are 4401', async () => {
  const id = await createJob(10, 24);
  expect(await watch(id, { token: 'nope' }).closed).toBe(4401);
  expect(await watch(id, { nothing: true }).closed).toBe(4401);
  expect(await watch(id, 'not json{').closed).toBe(4401);
  expect(await watch(id).closed).toBe(4401);
});

test('after the listener connection drops, subscribers get a fresh snapshot and events resume', async () => {
  const id = await createJob(10, 25);
  const ws = watch(id, { token: 'alice-dev-token' });
  await expect.poll(() => ws.messages.length).toBe(1);

  await pool.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = 'LISTEN job_events'",
  );
  // A change made while the listener is down is only visible through the new snapshot.
  await pool.query("UPDATE jobs SET status = 'queued' WHERE id = $1", [id]);
  await expect.poll(() => ws.messages.length, { timeout: 5000 }).toBe(2);
  expect(ws.messages[1]?.type).toBe('snapshot');
  expect(ws.messages[1]?.job.status).toBe('queued');

  await pool.query("UPDATE jobs SET status = 'failed' WHERE id = $1", [id]);
  expect(await ws.closed).toBe(1000);
  expect(ws.messages.at(-1)?.type).toBe('progress');
  expect(ws.messages.at(-1)?.status).toBe('failed');
});
