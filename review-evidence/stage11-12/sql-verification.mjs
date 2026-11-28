import 'dotenv/config';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import pg from 'pg';
import { assertLocalTestDatabase } from '../../api/test/support/database-safety.mjs';

// The legacy SQL schema differs from Prisma. Give it its own test database.
const database = new URL(assertLocalTestDatabase(process.env.TEST_DATABASE_URL));
database.pathname = '/trading_orders_sql_test';
assert.equal(database.pathname, '/trading_orders_sql_test');
const admin = new URL(database);
admin.pathname = '/postgres';
const client = new pg.Client({ connectionString: admin.href, connectionTimeoutMillis: 2000 });
try {
  await client.connect();
  const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    'trading_orders_sql_test',
  ]);
  if (!exists.rowCount) await client.query('CREATE DATABASE trading_orders_sql_test');
} finally {
  await client.end();
}
const fixture = new pg.Client({ connectionString: database.href, connectionTimeoutMillis: 2000 });
try {
  await fixture.connect();
  const { rows } = await fixture.query("SELECT to_regclass('public.orders') AS orders");
  if (!rows[0].orders) {
    await fixture.query(readFileSync('db/init/01-schema.sql', 'utf8'));
    await fixture.query(readFileSync('db/init/02-seed.sql', 'utf8'));
  }
} finally {
  await fixture.end();
}
console.log('Standalone SQL checks: dedicated local database trading_orders_sql_test.');
const result = spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm.cmd run test:db'], {
  stdio: 'inherit',
  windowsHide: true,
  env: {
    ...process.env,
    PSQL: resolve('tmp/postgresql/pgsql/bin/psql.exe'),
    PGHOST: database.hostname,
    PGPORT: database.port || '5432',
    PGUSER: decodeURIComponent(database.username),
    PGPASSWORD: decodeURIComponent(database.password),
    PGDATABASE: 'trading_orders_sql_test',
  },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
