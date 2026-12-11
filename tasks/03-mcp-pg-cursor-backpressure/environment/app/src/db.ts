import pg, { type Pool } from 'pg';

export const DEFAULT_DATABASE_URL =
  'postgresql://app_user:app_pass@127.0.0.1:5432/benchdb';

export function createPool(maxConnections = 6): Pool {
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    max: maxConnections,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 10000,
  });
  pool.on('error', () => {
    // Prevent unhandled pool error events from terminating the process.
  });
  return pool;
}
