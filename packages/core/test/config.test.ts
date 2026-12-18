import { expect, test } from 'vitest';
import { loadConfig } from '../src/infra/index.ts';

test('loadConfig rejects missing env', () => {
  expect(() => loadConfig()).toThrow();
});

test('loadConfig applies the default port', () => {
  process.env.DATABASE_URL = 'postgres://x';
  process.env.S3_BUCKET = 'b';
  process.env.SQS_CHUNKS_QUEUE = 'q';
  process.env.SQS_JOBS_QUEUE = 'j';
  delete process.env.PORT;
  expect(loadConfig().PORT).toBe(3000);
});
