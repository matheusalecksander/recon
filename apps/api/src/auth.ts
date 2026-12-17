import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

declare module 'fastify' {
  interface FastifyRequest {
    user: { id: string; name: string } | null;
  }
}

// shortcut: static per-user bearer tokens (SHA-256 in the DB): no login, no expiry, no rotation.
// Swap for OIDC/JWT validation before any real deployment (see ADR 5).
export function addAuth(app: FastifyInstance, pool: pg.Pool) {
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (token) {
      const hash = createHash('sha256').update(token).digest('hex');
      const { rows } = await pool.query(
        'SELECT id, name FROM users WHERE api_token_hash = $1',
        [hash],
      );
      req.user = rows[0] ?? null;
    }
    if (!req.user) return reply.code(401).send({ error: 'unauthorized' });
  });
}
