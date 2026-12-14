import assert from 'node:assert/strict';
import process from 'node:process';
import pg from 'pg';
import { assertLocalTestDatabase } from '../api/test/support/database-safety.mjs';

const url = assertLocalTestDatabase(process.env['TEST_RUNTIME_DATABASE_URL']);
assert.equal(url.username, 'trading_runtime');
const client = new pg.Client({ connectionString: url.href });
try {
  await client.connect();
  const { rows } = await client.query(`SELECT current_user AS name, rolsuper, rolcreatedb,
    rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname=current_user`);
  assert.deepEqual(rows[0], {
    name: 'trading_runtime',
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    rolreplication: false,
    rolbypassrls: false,
  });
  // Roll back even an unexpectedly permitted DDL operation; CI never destroys data.
  for (const sql of [
    'CREATE ROLE ci_runtime_must_not_create_roles',
    'DROP TABLE public.sessions',
    'ALTER TABLE public.sessions ADD COLUMN ci_forbidden text',
    'CREATE TABLE public.ci_runtime_forbidden(id int)',
    'CREATE SCHEMA ci_runtime_forbidden',
    'SELECT * FROM public._prisma_migrations',
    "UPDATE public.users SET password_hash='forbidden' WHERE false",
    'TRUNCATE public.sessions',
  ]) {
    await client.query('BEGIN');
    try {
      await assert.rejects(client.query(sql), (error) => error.code === '42501', sql);
    } finally {
      await client.query('ROLLBACK');
    }
  }
} finally {
  await client.end();
}
