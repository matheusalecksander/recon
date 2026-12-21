import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { GetQueueUrlCommand } from '@aws-sdk/client-sqs';
import websocket from '@fastify/websocket';
import { trace } from '@opentelemetry/api';
import {
  createS3,
  createSqs,
  type loadConfig,
  observeQueues,
} from '@recon/core/infra';
import Fastify from 'fastify';
import { addAuth } from './auth/auth.ts';
import { addDiscrepancyRoutes } from './discrepancies/routes.ts';
import { addJobEvents } from './events/events.ts';
import { createPool } from './infra/db.ts';
import { addJobRoutes } from './jobs/routes.ts';
import { addReportRoutes } from './reports/routes.ts';

export function buildApp(
  config: ReturnType<typeof loadConfig>,
  // The socket must send its token within this time; injectable so tests stay fast.
  opts: { wsAuthTimeoutMs?: number } = {},
) {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test' });
  const pool = createPool(config.DATABASE_URL);
  const s3 = createS3();
  const sqs = createSqs();
  // Also reported here, so the queue depth is known when every worker is down.
  observeQueues(sqs, [config.SQS_JOBS_QUEUE, config.SQS_CHUNKS_QUEUE]);

  app.addHook('onClose', async () => {
    await pool.end();
    s3.destroy();
    sqs.destroy();
  });

  // The HTTP instrumentation names server spans after the method only; add the route template
  // so traces read "POST /jobs/:id/start". A no-op when telemetry is off.
  app.addHook('onRequest', async (req) => {
    const route = req.routeOptions.url;
    if (!route) return;
    trace.getActiveSpan()?.updateName(`${req.method} ${route}`);
    trace.getActiveSpan()?.setAttribute('http.route', route);
  });

  addAuth(app, pool);
  app.register(websocket);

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
  addDiscrepancyRoutes({ app, pool });
  addReportRoutes({ app, pool });
  // A plugin, so the route is declared after @fastify/websocket has loaded.
  app.register(async (scope) =>
    addJobEvents({
      app: scope,
      pool,
      databaseUrl: config.DATABASE_URL,
      authTimeoutMs: opts.wsAuthTimeoutMs ?? 5000,
    }),
  );

  return app;
}
