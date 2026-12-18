import { createS3, createSqs, loadConfig } from '@recon/core/infra';
import pg from 'pg';
import { pino } from 'pino';
import { runWorker } from './worker.ts';

const config = loadConfig();
const log = pino();
const sqs = createSqs();
const s3 = createS3();
const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const ctl = new AbortController();

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    log.info({ sig }, 'shutting down');
    ctl.abort();
  });
}

await runWorker({ sqs, s3, pool, config, log, signal: ctl.signal });
await pool.end();
s3.destroy();
sqs.destroy();
