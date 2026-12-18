import type pg from 'pg';

// What repositories need: a Pool, or a PoolClient inside a transaction the caller controls.
export type Db = Pick<pg.Pool, 'query'>;
