import { parseArgs } from 'node:util';
import { createSqs, loadConfig } from '@recon/core/infra';
import { redrive } from './redrive.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { max: { type: 'string' } },
});
const config = loadConfig();
const queues = [config.SQS_JOBS_QUEUE, config.SQS_CHUNKS_QUEUE];
const [source] = positionals;
const max = values.max === undefined ? undefined : Number(values.max);
if (!source || positionals.length > 1 || !queues.includes(source)) {
  console.error('usage: pnpm redrive <jobs|chunks> [--max N]');
  process.exit(2);
}
if (max !== undefined && !(Number.isInteger(max) && max > 0)) {
  console.error('--max must be a positive integer');
  process.exit(2);
}

const sqs = createSqs();
try {
  const r = await redrive(sqs, source, max);
  console.log(`moved ${r.moved} message(s) from ${source}-dlq to ${source}`);
  if (r.jobIds.length) console.log(`jobs affected: ${r.jobIds.join(' ')}`);
} finally {
  sqs.destroy();
}
