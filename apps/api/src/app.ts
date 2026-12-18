import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { GetQueueUrlCommand } from '@aws-sdk/client-sqs';
import { createS3, createSqs, type loadConfig } from '@recon/core';
import Fastify from 'fastify';
import pg from 'pg';
import { addAuth } from './auth.ts';
import { addJobRoutes } from './jobs.ts';

export function buildApp(config: ReturnType<typeof loadConfig>) {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  const s3 = createS3();
  const sqs = createSqs();

  app.addHook('onClose', async () => {
    await pool.end();
    s3.destroy();
    sqs.destroy();
  });

  addAuth(app, pool);

  app.get('/health', async (_req, reply) => {
    const probes = {
      postgres: () => pool.query('SELECT 1'),
      s3: () => s3.send(new HeadBucketCommand({ Bucket: config.S3_BUCKET })),
      sqs: () =>
        sqs.send(
          new GetQueueUrlCommand({ QueueName: config.SQS_CHUNKS_QUEUE }),
        ),
    };
    const checks: Record<string, string> = {};
    await Promise.all(
      Object.entries(probes).map(async ([name, probe]) => {
        try {
          await probe();
          checks[name] = 'ok';
        } catch (err) {
          checks[name] = err instanceof Error ? err.message : String(err);
        }
      }),
    );
    const ok = Object.values(checks).every((c) => c === 'ok');
    return reply
      .code(ok ? 200 : 503)
      .send({ status: ok ? 'ok' : 'error', checks });
  });

  addJobRoutes({ app, pool, s3, sqs, config });

  return app;
}
