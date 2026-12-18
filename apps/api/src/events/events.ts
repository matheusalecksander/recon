import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { findUserByToken } from '../auth/auth.ts';
import type { Db } from '../infra/db.ts';
import * as jobsRepo from '../jobs/jobs.repo.ts';
import { presentJob } from '../jobs/present.ts';
import { createBuffer, isTerminal, progressKey } from './socket-buffer.ts';

const CHANNEL = 'job_events';
const authMessage = z.object({ token: z.string().min(1) });

interface Subscriber {
  push(event: Record<string, unknown>): void;
  resync(): Promise<void>;
}
type Progress = Parameters<typeof progressKey>[0];

// One dedicated connection (not the pool: LISTEN needs a session that stays open) that
// forwards each notification to the sockets subscribed to that job. Reconnects with backoff;
// notifications sent while it was down are lost, so every subscriber gets a fresh snapshot.
function listen(
  app: FastifyInstance,
  connectionString: string,
  onEvent: (e: Record<string, unknown> & { id: string }) => void,
  onReconnect: () => void,
) {
  let client: pg.Client | undefined;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let delay = 500;
  let first = true;

  const retry = () => {
    client?.removeAllListeners();
    client?.end().catch(() => {});
    client = undefined;
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void connect();
    }, delay);
    delay = Math.min(delay * 2, 30_000);
  };
  async function connect() {
    const c = new pg.Client({ connectionString });
    client = c;
    c.on('error', (err) => {
      app.log.warn({ err }, 'job events listener failed');
      retry();
    });
    c.on('end', retry);
    c.on('notification', (n) => {
      try {
        onEvent(JSON.parse(n.payload ?? ''));
      } catch (err) {
        app.log.error({ err }, 'bad job event payload');
      }
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${CHANNEL}`);
      delay = 500;
      if (!first) onReconnect();
      first = false;
    } catch (err) {
      app.log.warn({ err }, 'job events listener could not connect');
      retry();
    }
  }

  return {
    connect,
    async close() {
      closed = true;
      clearTimeout(timer);
      client?.removeAllListeners();
      await client?.end().catch(() => {});
    },
  };
}

// Multiple API instances work as-is: each one has its own LISTEN and forwards only to its own sockets.
export function addJobEvents(opts: {
  app: FastifyInstance;
  pool: Db;
  databaseUrl: string;
  authTimeoutMs: number;
}) {
  const { app, pool, databaseUrl, authTimeoutMs } = opts;
  const subs = new Map<string, Set<Subscriber>>();

  const listener = listen(
    app,
    databaseUrl,
    ({ id, ownerId: _owner, ...event }) => {
      for (const s of subs.get(id) ?? [])
        s.push({ type: 'progress', id, ...event });
    },
    () => {
      for (const set of subs.values())
        for (const s of set)
          s.resync().catch((err) => app.log.error({ err }, 'resync failed'));
    },
  );
  // Awaited, so a socket opened right after startup cannot miss events. A database that is
  // down does not block startup: the listener keeps retrying in the background.
  app.addHook('onReady', () => listener.connect());
  app.addHook('onClose', () => listener.close());

  app.get<{ Params: { id: string } }>(
    '/jobs/:id/events',
    { websocket: true, config: { public: true } },
    (socket: WebSocket, req) => {
      const open = () => socket.readyState === socket.OPEN;
      const send = (m: Record<string, unknown>) =>
        open() && socket.send(JSON.stringify(m));
      const close = (code: number, reason: string) => {
        if (socket.readyState < socket.CLOSING) socket.close(code, reason);
      };
      const timer = setTimeout(
        () => close(4401, 'unauthorized'),
        authTimeoutMs,
      );
      let registered: Set<Subscriber> | undefined;
      let sub: Subscriber | undefined;
      socket.on('close', () => {
        clearTimeout(timer);
        if (sub) registered?.delete(sub);
        if (registered?.size === 0) subs.delete(req.params.id);
      });
      // Only the first message counts; the stream is server to client afterwards.
      socket.once('message', async (raw) => {
        clearTimeout(timer);
        try {
          const msg = authMessage.safeParse(JSON.parse(raw.toString()));
          const user = msg.success
            ? await findUserByToken(pool, msg.data.token)
            : null;
          if (!user) return close(4401, 'unauthorized');
          const jobId = req.params.id;
          const owned = () => jobsRepo.findOwned(pool, jobId, user.id);
          if (!(await owned())) return close(4404, 'not_found');

          const buffer = createBuffer<Record<string, unknown>>(
            (e) => {
              send(e);
              if (isTerminal(String(e.status))) close(1000, 'done');
            },
            (e) => progressKey(e as unknown as Progress),
          );
          sub = {
            push: (e) => buffer.push(e),
            // Register first (done below), then read: anything committed from now on is queued.
            async resync() {
              buffer.hold();
              const job = await owned();
              if (!job) return close(4404, 'not_found');
              const snapshot = presentJob(job);
              send({ type: 'snapshot', job: snapshot });
              if (isTerminal(String(job.status))) return close(1000, 'done');
              buffer.release(progressKey(snapshot as unknown as Progress));
            },
          };
          registered = subs.get(jobId) ?? new Set();
          registered.add(sub);
          subs.set(jobId, registered);
          // Closed while we were reading: its close handler already ran, so unregister here.
          if (!open()) {
            registered.delete(sub);
            if (registered.size === 0) subs.delete(jobId);
            return;
          }
          await sub.resync();
        } catch (err) {
          app.log.error({ err }, 'job events socket failed');
          close(1011, 'error');
        }
      });
    },
  );
}
