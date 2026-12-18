import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const DIR = new URL('../../migrations/', import.meta.url);

// Applies the numbered .sql files in order, each in its own transaction.
export async function migrate(connectionString: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    // Serializes concurrent runners (e.g. several containers starting together).
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await client.query('SELECT name FROM schema_migrations')).rows.map(
        (r) => r.name,
      ),
    );
    const files = (await readdir(DIR)).filter((f) => f.endsWith('.sql')).sort();
    for (const name of files.filter((f) => !done.has(f))) {
      await client.query('BEGIN');
      try {
        await client.query(await readFile(new URL(name, DIR), 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [
          name,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
      console.log(`applied ${name}`);
    }
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  const { loadConfig } = await import('@recon/core/infra');
  await migrate(loadConfig().DATABASE_URL);
}
