import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../infra/db.ts';
import * as jobsRepo from '../jobs/jobs.repo.ts';
import * as discrepanciesRepo from './discrepancies.repo.ts';

export const discrepancyTypeParam = z
  .enum([
    'missing_credit',
    'amount_mismatch',
    'fee_above_contract',
    'duplicate_credit',
    'unexpected_credit',
  ])
  .optional();
const pageQuery = z.object({
  type: discrepancyTypeParam,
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

export function addDiscrepancyRoutes({
  app,
  pool,
}: {
  app: FastifyInstance;
  pool: Db;
}) {
  // Cursor pagination on the identity column: the cursor is the id of the last item seen.
  app.get<{ Params: { id: string } }>(
    '/jobs/:id/discrepancies',
    async (req, reply) => {
      const job = await jobsRepo.findOwned(
        pool,
        req.params.id,
        req.user?.id ?? '',
      );
      if (!job) return reply.code(404).send({ error: 'not_found' });
      const q = pageQuery.safeParse(req.query);
      if (!q.success) {
        return reply
          .code(400)
          .send({ error: 'invalid_query', issues: q.error.issues });
      }
      const { limit } = q.data;
      const rows = await discrepanciesRepo.page(pool, job.id, q.data);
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
}
