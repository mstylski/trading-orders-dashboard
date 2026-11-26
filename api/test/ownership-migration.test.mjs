import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import process from 'node:process';
import { it } from 'node:test';
import { URL } from 'node:url';
import pg from 'pg';
import { assertLocalTestDatabase } from './support/database-safety.mjs';

it('backfills historical operations via their orders, rejecting an incomplete reservation atomically', async () => {
  const db = new pg.Client({
    connectionString: assertLocalTestDatabase(process.env.TEST_DATABASE_URL).href,
  });
  const schema = 'ownership_test_' + randomUUID().replaceAll('-', '');
  const root = new URL('../prisma/migrations/', import.meta.url);
  const migration = '20261123000100_order_ownership_and_sessions';
  const sql = (name) => readFileSync(new URL(name + '/migration.sql', root), 'utf8');
  const key = randomUUID();
  await db.connect();
  try {
    await db.query('CREATE SCHEMA ' + schema);
    await db.query('SET search_path TO ' + schema);
    for (const dir of readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name < migration)
      .sort((a, b) => a.name.localeCompare(b.name))) {
      await db.query(sql(dir.name));
    }
    await db.query(`INSERT INTO contract_types VALUES (1, 100);
      INSERT INTO instruments VALUES ('XYZ', 1);
      INSERT INTO orders (id, symbol, side, size, open_price, open_time, swap) VALUES (7, 'XYZ', 'SELL', 1, 13, now(), 0);
      INSERT INTO order_closures VALUES (7, 12, now());`);
    const historical = {
      id: 7,
      symbol: 'XYZ',
      side: 'SELL',
      size: 1,
      openPrice: 13,
      openTime: 123,
      swap: 0,
    };
    for (const [table, scope, body] of [
      ['order_creations', 'POST /orders', historical],
      [
        'order_closure_operations',
        'POST /orders/:id/close',
        { ...historical, closeTime: 456, closePrice: 12 },
      ],
    ]) {
      await db.query(
        'INSERT INTO ' +
          table +
          ' (scope,key,request_hash,status_code,response_body,order_id) VALUES ($1,$2,$3,201,$4,7)',
        [scope, key, 'a'.repeat(64), JSON.stringify({ data: body })],
      );
    }
    const history = async () => {
      const result = [];
      for (const table of [
        'orders',
        'order_closures',
        'order_creations',
        'order_closure_operations',
      ]) {
        result.push(
          (await db.query("SELECT to_jsonb(t) - 'user_id' AS data FROM " + table + ' t')).rows,
        );
      }
      return result;
    };
    const before = await history();
    await db.query('INSERT INTO order_creations (scope,key,request_hash) VALUES ($1,$2,$3)', [
      'POST /orders',
      randomUUID(),
      'b'.repeat(64),
    ]);
    await assert.rejects(db.query(sql(migration)), /consistent owner/);
    await db.query('ROLLBACK');
    assert.equal((await db.query("SELECT to_regclass('users') AS table")).rows[0].table, null);
    await db.query('DELETE FROM order_creations WHERE order_id IS NULL');
    await db.query(sql(migration));
    assert.deepEqual(await history(), before);
    const {
      rows: [owner],
    } = await db.query("SELECT id FROM users WHERE login='demo-a'");
    for (const table of [
      'orders',
      'order_closures',
      'order_creations',
      'order_closure_operations',
    ]) {
      assert.deepEqual((await db.query('SELECT user_id FROM ' + table)).rows, [
        { user_id: owner.id },
      ]);
    }
    await db.query(
      "INSERT INTO users(login,password_hash) SELECT 'demo-b', password_hash FROM users WHERE id=$1",
      [owner.id],
    );
    await assert.rejects(
      db.query("UPDATE order_creations SET user_id=(SELECT id FROM users WHERE login='demo-b')"),
      { code: '23503' },
    );
  } finally {
    try {
      await db.query('ROLLBACK');
      await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await db.end();
    }
  }
});
