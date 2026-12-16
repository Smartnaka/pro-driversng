import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { Pool } from 'pg';

dotenv.config();

export async function applyBookingDatabaseConstraints(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const host = process.env.SQL_HOST;
  const database = process.env.SQL_DB_NAME;
  const user = process.env.SQL_ADMIN_USER || process.env.SQL_USER;
  const password = process.env.SQL_ADMIN_PASSWORD || process.env.SQL_PASSWORD;

  if (!databaseUrl && (!host || !database || !user || !password)) {
    throw new Error(
      'DATABASE_URL or SQL_HOST, SQL_DB_NAME, SQL_ADMIN_USER, and SQL_ADMIN_PASSWORD must be configured to apply database constraints.'
    );
  }

  const sqlPath = path.resolve(
    process.cwd(),
    'drizzle/0006_booking_integrity_and_exclusions.sql'
  );
  const migrationSql = fs.readFileSync(sqlPath, 'utf8');

  const needsSsl =
    Boolean(databaseUrl) &&
    (/\.render\.com\b/i.test(databaseUrl!) ||
      /\.neon\.tech\b/i.test(databaseUrl!) ||
      /sslmode=require/i.test(databaseUrl!));

  const pool = new Pool(
    databaseUrl
      ? {
          connectionString: databaseUrl,
          ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
          max: 2,
          connectionTimeoutMillis: 15000,
        }
      : {
          host,
          database,
          user,
          password,
          max: 2,
          connectionTimeoutMillis: 15000,
        }
  );

  try {
    await pool.query(migrationSql);
    console.log('Applied PostgreSQL btree_gist and booking exclusion constraints.');
  } finally {
    await pool.end();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isEntrypoint) {
  applyBookingDatabaseConstraints().catch((err) => {
    console.error('Failed to apply PostgreSQL booking constraints:', err);
    process.exit(1);
  });
}
