import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../infra/db.ts';
import * as usersRepo from './users.repo.ts';

declare module 'fastify' {
  // Routes that do their own authentication (the WebSocket reads the token from its first message).
  interface FastifyContextConfig {
    public?: boolean;
  }
  interface FastifyRequest {
    user: { id: string; name: string } | null;
  }
}

export const findUserByToken = (db: Db, token: string) =>
  usersRepo.findByTokenHash(
    db,
    createHash('sha256').update(token).digest('hex'),
  );

// shortcut: static per-user bearer tokens (SHA-256 in the DB): no login, no expiry, no rotation.
// Swap for OIDC/JWT validation before any real deployment (see ADR 5).
export function addAuth(app: FastifyInstance, db: Db) {
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health' || req.routeOptions.config.public) return;
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (token) req.user = await findUserByToken(db, token);
    if (!req.user) return reply.code(401).send({ error: 'unauthorized' });
  });
}
