import { Readable } from 'node:stream';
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
import { CSV_HEADER, csvLine, type DiscrepancyCsvRow } from './csv.ts';

const UPLOAD_URL_TTL_SECONDS = 15 * 60;
const CSV_PAGE_SIZE = 5000;

interface Deps {
  app: FastifyInstance;
  pool: pg.Pool;
  s3: S3Client;
  sqs: SQSClient;
  config: ReturnType<typeof loadConfig>;
}

export const presentJob = (j: Record<string, unknown>) => ({
  id: j.id,
  status: j.status,
  createdAt: j.created_at,
  queuedAt: j.queued_at,
  ingestedAt: j.ingested_at,
  reconciledAt: j.reconciled_at,
  contract: j.contract,
  summary: j.summary,
  failureReason: j.failure_reason,
  totals: { sales: j.total_sales, bank: j.total_bank },
  processed: {
    sales: j.processed_sales,
    bank: j.processed_bank,
    invalid: { sales: j.invalid_sales, bank: j.invalid_bank },
  },
});
// Another user's job is a 404, never a 403, so ids do not leak.
export const findOwnedJob = async (
  pool: pg.Pool,
  id: string,
  ownerId: string,
) =>
  z.uuid().safeParse(id).success
    ? (
        await pool.query('SELECT * FROM jobs WHERE id = $1 AND owner_id = $2', [
          id,
          ownerId,
        ])
      ).rows[0]
    : undefined;

export function addJobRoutes({ app, pool, s3, sqs, config }: Deps) {
  const present = presentJob;
  const findOwned = (id: string, ownerId: string) =>
    findOwnedJob(pool, id, ownerId);

  app.post('/jobs', async (req, reply) => {
    const body = z.object({ contract: contractSchema }).safeParse(req.body);
    if (!body.success) {
      return reply
        .code(400)
        .send({ error: 'invalid_body', issues: body.error.issues });
    }
    const id = crypto.randomUUID();
    const keys = { sales: `jobs/${id}/sales.csv`, bank: `jobs/${id}/bank.csv` };
    await pool.query(
      `INSERT INTO jobs (id, owner_id, status, contract, sales_key, bank_key)
       VALUES ($1, $2, 'awaiting_upload', $3, $4, $5)`,
      [id, req.user?.id, body.data.contract, keys.sales, keys.bank],
    );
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
    const { rows } = await pool.query(
      'SELECT * FROM jobs WHERE owner_id = $1 ORDER BY created_at DESC, id LIMIT $2',
      [req.user?.id, q.data.limit],
    );
    return { items: rows.map(present) };
  });

  app.get<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    const job = await findOwned(req.params.id, req.user?.id ?? '');
    return job ? present(job) : reply.code(404).send({ error: 'not_found' });
  });

  const typeParam = z
    .enum([
      'missing_credit',
      'amount_mismatch',
      'fee_above_contract',
      'duplicate_credit',
      'unexpected_credit',
    ])
    .optional();
  const pageQuery = z.object({
    type: typeParam,
    nsu: z
      .string()
      .regex(/^\d{1,32}$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    cursor: z
      .string()
      .regex(/^\d{1,18}$/)
      .optional(),
  });
  // Cursor pagination on the identity column: the cursor is the id of the last item seen.
  app.get<{ Params: { id: string } }>(
    '/jobs/:id/discrepancies',
    async (req, reply) => {
      const job = await findOwned(req.params.id, req.user?.id ?? '');
      if (!job) return reply.code(404).send({ error: 'not_found' });
      const q = pageQuery.safeParse(req.query);
      if (!q.success) {
        return reply
          .code(400)
          .send({ error: 'invalid_query', issues: q.error.issues });
      }
      const { type, nsu, limit, cursor } = q.data;
      const { rows } = await pool.query(
        `SELECT d.*, to_char(s.sale_date, 'YYYY-MM-DD') AS sale_date, s.brand, s.modality,
                to_char(s.expected_payment_date, 'YYYY-MM-DD') AS expected_payment_date
         FROM discrepancies d
         LEFT JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
         WHERE d.job_id = $1 AND ($2::text IS NULL OR d.type = $2)
           AND ($3::text IS NULL OR d.nsu = $3) AND ($4::bigint IS NULL OR d.id > $4)
         ORDER BY d.id LIMIT $5`,
        [job.id, type ?? null, nsu ?? null, cursor ?? null, limit + 1],
      );
      const items = rows.slice(0, limit).map((d) => ({
        id: d.id,
        type: d.type,
        nsu: d.nsu,
        installment: d.installment,
        salesLine: d.sales_line,
        bankLine: d.bank_line,
        // bigint arrives as a string; cents stay far below 2^53.
        expectedCents:
          d.expected_cents === null ? null : Number(d.expected_cents),
        actualCents: d.actual_cents === null ? null : Number(d.actual_cents),
        saleDate: d.sale_date,
        brand: d.brand,
        modality: d.modality,
        expectedPaymentDate: d.expected_payment_date,
      }));
      return {
        items,
        nextCursor: rows.length > limit ? items[limit - 1]?.id : null,
      };
    },
  );

  // Streams the report: one keyset page (5,000 rows) at a time, so memory stays flat and no
  // transaction or cursor stays open while a slow client downloads.
  async function* csvChunks(jobId: string, type: string | null) {
    yield `${CSV_HEADER}\n`;
    let cursor: string | null = null;
    for (;;) {
      const { rows }: { rows: (DiscrepancyCsvRow & { id: string })[] } =
        await pool.query(
          `SELECT d.id, d.type, d.nsu, d.installment, d.sales_line, d.bank_line,
                  d.expected_cents, d.actual_cents,
                  to_char(s.sale_date, 'YYYY-MM-DD') AS sale_date, s.brand, s.modality,
                  to_char(s.expected_payment_date, 'YYYY-MM-DD') AS expected_payment_date
           FROM discrepancies d
           LEFT JOIN sales s ON s.job_id = d.job_id AND s.line = d.sales_line
           WHERE d.job_id = $1 AND ($2::text IS NULL OR d.type = $2)
             AND ($3::bigint IS NULL OR d.id > $3)
           ORDER BY d.id LIMIT $4`,
          [jobId, type, cursor, CSV_PAGE_SIZE],
        );
      if (!rows.length) return;
      yield rows.map(csvLine).join('');
      if (rows.length < CSV_PAGE_SIZE) return;
      cursor = rows[rows.length - 1]?.id ?? null;
    }
  }
  app.get<{ Params: { id: string } }>(
    '/jobs/:id/discrepancies.csv',
    async (req, reply) => {
      const job = await findOwned(req.params.id, req.user?.id ?? '');
      if (!job) return reply.code(404).send({ error: 'not_found' });
      const q = z.object({ type: typeParam }).safeParse(req.query);
      if (!q.success) {
        return reply
          .code(400)
          .send({ error: 'invalid_query', issues: q.error.issues });
      }
      if (job.status !== 'reconciled') {
        return reply.code(409).send({ error: 'not_reconciled' });
      }
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header(
          'Content-Disposition',
          `attachment; filename="recon-${job.id}-discrepancies.csv"`,
        )
        .send(Readable.from(csvChunks(job.id, q.data.type ?? null)));
    },
  );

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
        const { rows } = await db.query(
          `UPDATE jobs SET status = 'queued', queued_at = now()
           WHERE id = $1 AND status = 'awaiting_upload' RETURNING *`,
          [job.id],
        );
        if (rows[0]) {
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
        return present(rows[0] ?? (await findOwned(job.id, job.owner_id)));
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      } finally {
        db.release();
      }
    },
  );
}
