import type { S3Client } from '@aws-sdk/client-s3';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { GetQueueUrlCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { loadConfig } from '@recon/core/infra';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { contractSchema } from './contract.ts';
import * as jobsRepo from './jobs.repo.ts';
import { presentJob } from './present.ts';

const UPLOAD_URL_TTL_SECONDS = 15 * 60;

interface Deps {
  app: FastifyInstance;
  pool: pg.Pool;
  s3: S3Client;
  sqs: SQSClient;
  config: ReturnType<typeof loadConfig>;
}

export function addJobRoutes({ app, pool, s3, sqs, config }: Deps) {
  const present = presentJob;
  const findOwned = (id: string, ownerId: string) =>
    jobsRepo.findOwned(pool, id, ownerId);

  app.post('/jobs', async (req, reply) => {
    const body = z.object({ contract: contractSchema }).safeParse(req.body);
    if (!body.success) {
      return reply
        .code(400)
        .send({ error: 'invalid_body', issues: body.error.issues });
    }
    const id = crypto.randomUUID();
    const keys = { sales: `jobs/${id}/sales.csv`, bank: `jobs/${id}/bank.csv` };
    await jobsRepo.create(pool, {
      id,
      ownerId: req.user?.id,
      contract: body.data.contract,
      salesKey: keys.sales,
      bankKey: keys.bank,
    });
    const sign = async (Key: string) => ({
      key: Key,
      url: await getSignedUrl(
        s3,
        new PutObjectCommand({ Bucket: config.S3_BUCKET, Key }),
        { expiresIn: UPLOAD_URL_TTL_SECONDS },
      ),
    });
    return reply.code(201).send({
      id,
      status: 'awaiting_upload',
      uploads: { sales: await sign(keys.sales), bank: await sign(keys.bank) },
    });
  });

  const listQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
  });
  app.get('/jobs', async (req, reply) => {
    const q = listQuery.safeParse(req.query);
    if (!q.success) {
      return reply
        .code(400)
        .send({ error: 'invalid_query', issues: q.error.issues });
    }
    const rows = await jobsRepo.listByOwner(pool, req.user?.id, q.data.limit);
    return { items: rows.map(present) };
  });

  app.get<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    const job = await findOwned(req.params.id, req.user?.id ?? '');
    return job ? present(job) : reply.code(404).send({ error: 'not_found' });
  });

  let queueUrl: string | undefined;
  app.post<{ Params: { id: string } }>(
    '/jobs/:id/start',
    async (req, reply) => {
      const job = await findOwned(req.params.id, req.user?.id ?? '');
      if (!job) return reply.code(404).send({ error: 'not_found' });
      if (job.status !== 'awaiting_upload') return present(job);

      for (const [name, Key] of [
        ['sales', job.sales_key],
        ['bank', job.bank_key],
      ]) {
        try {
          await s3.send(
            new HeadObjectCommand({ Bucket: config.S3_BUCKET, Key }),
          );
        } catch (err) {
          if ((err as { name?: string }).name !== 'NotFound') throw err;
          return reply.code(409).send({ error: 'missing_upload', file: name });
        }
      }

      // The UPDATE takes the row lock and the publish happens before COMMIT: a concurrent
      // start waits, then matches no row and publishes nothing. If the publish fails the
      // transaction rolls back and the job stays awaiting_upload, so the client can retry.
      // Crash between publish and COMMIT can duplicate the message; consumers must be idempotent.
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const queued = await jobsRepo.markQueued(db, job.id);
        if (queued) {
          queueUrl ??= (
            await sqs.send(
              new GetQueueUrlCommand({ QueueName: config.SQS_JOBS_QUEUE }),
            )
          ).QueueUrl;
          await sqs.send(
            new SendMessageCommand({
              QueueUrl: queueUrl,
              MessageBody: JSON.stringify({ jobId: job.id }),
            }),
          );
        }
        await db.query('COMMIT');
        const current = queued ?? (await findOwned(job.id, job.owner_id));
        if (!current) throw new Error('job disappeared after start');
        return present(current);
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      } finally {
        db.release();
      }
    },
  );
}
