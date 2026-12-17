import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  GetQueueUrlCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { BANK_HEADER, SALE_HEADER } from '@recon/core/domain';
import type pg from 'pg';
import { completeJob, type OnIngested } from './ingest.ts';
import { FileError, splitLines } from './split.ts';

interface Deps {
  pool: pg.Pool;
  s3: S3Client;
  sqs: SQSClient;
  bucket: string;
  chunksQueue: string;
  onIngested: OnIngested;
}

const SEND_PARALLELISM = 10;

// Handles one `jobs` message. Returns normally when the message can be deleted.
// A redelivery of a job still in `splitting` (the first splitter crashed) redoes the whole
// split; that is safe because ingestion is idempotent per (job, line).
export async function splitJob(deps: Deps, jobId: string) {
  const { pool, s3, sqs, bucket, chunksQueue, onIngested } = deps;
  // `start` publishes before its COMMIT (ADR 4). The UPDATE below would skip a row whose
  // committed status is still awaiting_upload instead of waiting, and the job would be lost;
  // taking the row lock first waits for that commit. Autocommit releases it right away.
  await pool.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [jobId]);
  const { rows } = await pool.query(
    `UPDATE jobs SET status = 'splitting'
     WHERE id = $1 AND status IN ('queued', 'splitting') RETURNING sales_key, bank_key`,
    [jobId],
  );
  if (!rows[0]) {
    const exists = await pool.query('SELECT 1 FROM jobs WHERE id = $1', [
      jobId,
    ]);
    if (!exists.rowCount) throw new Error(`job ${jobId} does not exist`);
    return; // already split (duplicate message) or not started: nothing to do
  }

  const { QueueUrl } = await sqs.send(
    new GetQueueUrlCommand({ QueueName: chunksQueue }),
  );
  const split = async (file: 'sales' | 'bank', Key: string, header: string) => {
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key }));
    const input = obj.Body as Readable;
    let total = 0;
    let pending: Promise<unknown>[] = [];
    try {
      for await (const b of splitLines(
        createInterface({ input, crlfDelay: Infinity }),
        header,
      )) {
        total += b.lines.length;
        // Raw lines travel in the message (ADR 6), so the worker needs no S3 access for a batch.
        pending.push(
          sqs.send(
            new SendMessageCommand({
              QueueUrl,
              MessageBody: JSON.stringify({ jobId, file, ...b }),
            }),
          ),
        );
        // shortcut: sends in groups of 10 and waits; one slow send stalls the group. Fine for ~100 messages per file.
        if (pending.length >= SEND_PARALLELISM) {
          await Promise.all(pending);
          pending = [];
        }
      }
    } catch (err) {
      if (err instanceof FileError)
        throw new FileError(`${file}.csv: ${err.message}`);
      throw err;
    } finally {
      await Promise.allSettled(pending); // no orphan rejections if the loop threw mid-group
      input.destroy();
    }
    await Promise.all(pending);
    return total;
  };

  try {
    const sales = await split('sales', rows[0].sales_key, SALE_HEADER);
    const bank = await split('bank', rows[0].bank_key, BANK_HEADER);
    await pool.query(
      `UPDATE jobs SET total_sales = $2, total_bank = $3, status = 'processing'
       WHERE id = $1 AND status = 'splitting'`,
      [jobId, sales, bank],
    );
    // Every batch may already have been stored before the totals were known.
    await completeJob(pool, jobId, onIngested);
  } catch (err) {
    if (!(err instanceof FileError)) throw err;
    await pool.query(
      `UPDATE jobs SET status = 'failed', failure_reason = $2
       WHERE id = $1 AND status = 'splitting'`,
      [jobId, err.message],
    );
  }
}
