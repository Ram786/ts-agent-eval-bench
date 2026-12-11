import pg from 'pg';

export type Pool = pg.Pool;

const DEFAULT_DATABASE_URL =
  'postgresql://app_user:app_pass@127.0.0.1:5432/benchdb';

let defaultPool: pg.Pool | null = null;

export function createPool(): pg.Pool {
  return new pg.Pool({
    connectionString: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    max: 10,
  });
}

export function getDefaultPool(): pg.Pool {
  if (!defaultPool) {
    defaultPool = createPool();
  }
  return defaultPool;
}

export async function closeDefaultPool(): Promise<void> {
  if (defaultPool) {
    const poolToClose = defaultPool;
    defaultPool = null;
    await poolToClose.end();
  }
}
