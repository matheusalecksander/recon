import { createSqs, loadConfig } from '@recon/core';
import { pino } from 'pino';
import { runWorker } from './worker.ts';

const config = loadConfig();
const log = pino();
const sqs = createSqs();
const ctl = new AbortController();

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    log.info({ sig }, 'shutting down');
    ctl.abort();
  });
}

await runWorker({
  sqs,
  queueName: config.SQS_CHUNKS_QUEUE,
  log,
  signal: ctl.signal,
});
sqs.destroy();
