import { loadConfig } from '@recon/core/infra';
import { afterAll, expect, test } from 'vitest';
import { buildApp } from '../../src/app.ts';

const app = buildApp(loadConfig());
afterAll(() => app.close());

test('GET /health checks postgres, s3 and sqs', async () => {
  const res = await app.inject('/health');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({
    status: 'ok',
    checks: { postgres: 'ok', s3: 'ok', sqs: 'ok' },
  });
});

test('GET /health returns 503 naming the failing dependency', async () => {
  const bad = buildApp({ ...loadConfig(), S3_BUCKET: 'does-not-exist' });
  const res = await bad.inject('/health');
  await bad.close();
  expect(res.statusCode).toBe(503);
  expect(res.json().checks.s3).not.toBe('ok');
});
