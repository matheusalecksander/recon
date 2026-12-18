import type { Db } from '../infra/db.ts';

export interface UserRow {
  id: string;
  name: string;
}

export async function findByTokenHash(
  db: Db,
  hash: string,
): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>(
    'SELECT id, name FROM users WHERE api_token_hash = $1',
    [hash],
  );
  return rows[0] ?? null;
}
