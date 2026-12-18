import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { createSqs, loadConfig } from '@recon/core';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { CONTRACT } from '../../generator/src/generate.ts';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';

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
