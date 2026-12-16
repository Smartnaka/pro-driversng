import dotenv from 'dotenv';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

dotenv.config({ quiet: true });

declare global {
  var _postgresPool: Pool | undefined;
}

const TRANSIENT_IDLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  '57P01',
  '57P02',
  '57P03',
]);

export function isTransientIdlePoolError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; message?: unknown };
  if (
    typeof candidate.code === 'string' &&
    TRANSIENT_IDLE_ERROR_CODES.has(candidate.code)
  ) {
    return true;
  }
  const msg = typeof candidate.message === 'string' ? candidate.message : '';
  return (
    msg.includes('Connection terminated unexpectedly') ||
    msg.includes('Connection terminated') ||
    msg.includes('terminating connection due to administrator command')
  );
}

function buildPoolConfig(): PoolConfig {
  const isVercelServerless =
    process.env.VERCEL === '1' || process.env.VERCEL === 'true';
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const sslMode = process.env.PG_SSL?.trim().toLowerCase();
  const rejectUnauthorized = process.env.PG_SSL_REJECT_UNAUTHORIZED !== 'false';

  let ssl: PoolConfig['ssl'];
  if (sslMode === 'false' || sslMode === 'disable') {
    ssl = undefined;
  } else if (sslMode === 'no-verify') {
    ssl = { rejectUnauthorized: false };
  } else if (sslMode === 'true' || sslMode === 'require') {
    ssl = { rejectUnauthorized };
  } else if (
    databaseUrl &&
    (/\.render\.com\b/i.test(databaseUrl) ||
      /\.neon\.tech\b/i.test(databaseUrl) ||
      /sslmode=require/i.test(databaseUrl))
  ) {
    ssl = { rejectUnauthorized: false };
  }

  const baseConfig: PoolConfig = {
    max: isVercelServerless ? 3 : 10,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 15000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    ...(ssl ? { ssl } : {}),
  };

  if (databaseUrl) {
    return {
      ...baseConfig,
      connectionString: databaseUrl,
    };
  }

  const parsedPort = process.env.SQL_PORT?.trim()
    ? Number(process.env.SQL_PORT.trim())
    : undefined;

  return {
    ...baseConfig,
    host: process.env.SQL_HOST,
    ...(parsedPort && Number.isInteger(parsedPort) ? { port: parsedPort } : {}),
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: process.env.SQL_DB_NAME,
  };
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildPoolConfig());

    global._postgresPool.on('error', (err) => {
      if (isTransientIdlePoolError(err)) {
        console.warn(
          'Idle SQL pool client closed by database/network; pool will reconnect on next query.'
        );
        return;
      }
      console.error(
        'Unexpected SQL pool error:',
        err instanceof Error ? err.message : String(err)
      );
    });
  }
  return global._postgresPool;
};

export const pool = createPool();

export const closePool = async (): Promise<void> => {
  const activePool = global._postgresPool;
  if (!activePool) {
    return;
  }
  global._postgresPool = undefined;
  await activePool.end();
};

export const db = drizzle(pool, { schema });
