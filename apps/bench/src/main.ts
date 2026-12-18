// Times a job from start to reconciled with 1, 2 and 4 worker processes and checks every
// result against the generator's answer key. Needs `docker compose up` and `pnpm migrate`,
// and no other worker consuming the queues.
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import {
  type Expected,
  type JobView,
  median,
  mismatches,
  phases,
} from './check.ts';

const ROOT = join(import.meta.dirname, '../../..');
const { values } = parseArgs({
  options: {
    workers: { type: 'string', default: '1,2,4' },
    runs: { type: 'string', default: '3' },
    sales: { type: 'string', default: '100000' },
    port: { type: 'string', default: '3100' },
  },
});
const workerCounts = values.workers.split(',').map(Number);
const runs = Number(values.runs);
const sales = Number(values.sales);
const port = Number(values.port);
if (
  !workerCounts.every((n) => Number.isInteger(n) && n > 0) ||
  ![runs, sales, port].every((n) => Number.isInteger(n) && n > 0)
) {
  console.error(
    'usage: pnpm bench [--workers 1,2,4] [--runs 3] [--sales 100000] [--port 3100]',
  );
  process.exit(2);
}

const API = `http://localhost:${port}`;
const AUTH = { authorization: 'Bearer alice-dev-token' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

const children = new Set<ChildProcess>();
function start(script: string, env: Record<string, string> = {}) {
  const c = spawn(process.execPath, [join(ROOT, script)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  children.add(c);
  c.on('exit', () => children.delete(c));
  return c;
}
async function stop(c: ChildProcess) {
  if (c.exitCode !== null || c.signalCode !== null) return;
  c.kill('SIGTERM');
  await once(c, 'exit');
}
// Never leave a worker or the API behind, whatever ends the benchmark.
process.on('exit', () => {
  for (const c of children) c.kill('SIGKILL');
});
process.on('SIGINT', () => process.exit(130));

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { ...AUTH, 'content-type': 'application/json', ...init.headers },
  });
  if (!res.ok)
    throw new Error(`${init.method ?? 'GET'} ${path}: ${res.status}`);
  return (await res.json()) as T;
}

// Same path as the web app: create, upload both files to the presigned URLs, start, wait.
async function runJob(
  files: { sales: Uint8Array<ArrayBuffer>; bank: Uint8Array<ArrayBuffer> },
  contract: unknown,
) {
  const { id, uploads } = await call<{
    id: string;
    uploads: Record<'sales' | 'bank', { url: string }>;
  }>('/jobs', { method: 'POST', body: JSON.stringify({ contract }) });
  for (const f of ['sales', 'bank'] as const) {
    const res = await fetch(uploads[f].url, {
      method: 'PUT',
      body: files[f],
    });
    if (!res.ok) throw new Error(`upload ${f}: ${res.status}`);
  }
  await call(`/jobs/${id}/start`, { method: 'POST', body: '{}' });
  for (const t0 = Date.now(); Date.now() - t0 < 180_000; await sleep(100)) {
    const job = await call<JobView & { id: string }>(`/jobs/${id}`);
    if (job.status === 'reconciled' || job.status === 'failed') return job;
  }
  throw new Error(`job ${id} did not finish in 180 s`);
}

// Deletes the job's rows so every run starts from tables of the same size.
// shortcut: the uploaded files stay in the local bucket (~15 MB per run); fine for a local benchmark.
async function cleanup(pool: pg.Pool, id: string) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    for (const t of ['discrepancies', 'row_errors', 'sales', 'bank_credits'])
      await db.query(`DELETE FROM ${t} WHERE job_id = $1`, [id]);
    await db.query('DELETE FROM jobs WHERE id = $1', [id]);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally {
    db.release();
  }
}

const dir = join(ROOT, 'data', `bench-${sales}`);
if (!existsSync(join(dir, 'expected.json'))) {
  console.log(`generating ${sales} sales into ${dir}`);
  const g = spawn(
    process.execPath,
    [
      join(ROOT, 'apps/generator/src/main.ts'),
      '--sales',
      String(sales),
      '--seed',
      '42',
      '--out',
      dir,
    ],
    { stdio: 'inherit' },
  );
  const [code] = await once(g, 'exit');
  if (code !== 0) throw new Error('generator failed');
}
const files = {
  sales: new Uint8Array(await readFile(join(dir, 'sales.csv'))),
  bank: new Uint8Array(await readFile(join(dir, 'bank.csv'))),
};
const contract = JSON.parse(await readFile(join(dir, 'contract.json'), 'utf8'));
const expected = JSON.parse(
  await readFile(join(dir, 'expected.json'), 'utf8'),
) as Expected;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const api = start('apps/api/src/main.ts', { PORT: String(port) });
for (let i = 0; ; i++) {
  if (i > 75) throw new Error(`API did not answer on ${API}/health`);
  if (
    await fetch(`${API}/health`).then(
      (r) => r.ok,
      () => false,
    )
  )
    break;
  await sleep(200);
}

const cpu = cpus();
console.log(
  `${sales} sales | ${cpu[0]?.model} x${cpu.length}, ${Math.round(totalmem() / 2 ** 30)} GB | WORKER_CONCURRENCY=${process.env.WORKER_CONCURRENCY ?? 4} | ${runs} run(s) each`,
);
const rows: {
  n: number;
  totalMs: number;
  ingestMs: number;
  matchMs: number;
}[][] = [];
try {
  for (const n of workerCounts) {
    const workers = Array.from({ length: n }, () =>
      start('apps/worker/src/main.ts'),
    );
    await sleep(2000); // let every worker reach its first long poll
    const mine: (typeof rows)[number] = [];
    for (let r = 1; r <= runs; r++) {
      const job = await runJob(files, contract);
      const bad = mismatches(job, expected);
      const p = phases(job);
      console.log(
        `${n} worker(s), run ${r}: ${seconds(p.totalMs)} (ingest ${seconds(p.ingestMs)}, match ${seconds(p.matchMs)})${bad.length ? ` WRONG: ${bad.join('; ')}` : ', matches the answer key'}`,
      );
      if (bad.length) process.exitCode = 1;
      mine.push({ n, ...p });
      await cleanup(pool, job.id);
    }
    rows.push(mine);
    await Promise.all(workers.map(stop));
  }
} finally {
  await stop(api);
  await pool.end();
}

console.log('\n| Workers | Start to reconciled | Ingestion | Matching |');
console.log('| ------: | ------------------: | --------: | -------: |');
for (const mine of rows) {
  const m = (k: 'totalMs' | 'ingestMs' | 'matchMs') =>
    seconds(median(mine.map((x) => x[k])));
  console.log(
    `| ${mine[0]?.n} | ${m('totalMs')} | ${m('ingestMs')} | ${m('matchMs')} |`,
  );
}
console.log(`\nMedian of ${runs} run(s).`);
