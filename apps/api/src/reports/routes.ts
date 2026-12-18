import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { discrepancyTypeParam } from '../discrepancies/routes.ts';
import type { Db } from '../infra/db.ts';
import * as jobsRepo from '../jobs/jobs.repo.ts';
import { CSV_HEADER, csvLine } from './csv.ts';
import * as reportsRepo from './reports.repo.ts';

const CSV_PAGE_SIZE = 5000;

// Streams the report: one keyset page (5,000 rows) at a time, so memory stays flat and no
// transaction or cursor stays open while a slow client downloads.
async function* csvChunks(pool: Db, jobId: string, type: string | null) {
  yield `${CSV_HEADER}\n`;
  let cursor: string | null = null;
  for (;;) {
    const rows = await reportsRepo.discrepancyPage(
      pool,
      jobId,
      type,
      cursor,
      CSV_PAGE_SIZE,
    );
    if (!rows.length) return;
    yield rows.map(csvLine).join('');
    if (rows.length < CSV_PAGE_SIZE) return;
    cursor = rows[rows.length - 1]?.id ?? null;
  }
}

export function addReportRoutes({
  app,
  pool,
}: {
  app: FastifyInstance;
  pool: Db;
}) {
  app.get<{ Params: { id: string } }>(
    '/jobs/:id/discrepancies.csv',
    async (req, reply) => {
      const job = await jobsRepo.findOwned(
        pool,
        req.params.id,
        req.user?.id ?? '',
      );
      if (!job) return reply.code(404).send({ error: 'not_found' });
      const q = z.object({ type: discrepancyTypeParam }).safeParse(req.query);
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
        .send(Readable.from(csvChunks(pool, job.id, q.data.type ?? null)));
    },
  );
}
