import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { backup, restore } from './database.mjs';

const body = Buffer.from([0x50, 0x47, 0x44, 0x4d, 0x50, 0x00, 0xff, 0x80]);

function fixture(t) {
  mkdirSync('tmp', { recursive: true });
  const dir = mkdtempSync('tmp/local-backup-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'test.dump') };
}

test('backup preserves binary bytes, verifies readability and writes a matching checksum', (t) => {
  const { dir, file } = fixture(t);
  const calls = [];
  backup(file, (args, options) => {
    calls.push(args);
    if (args.some((arg) => arg.includes('pg_dump'))) {
      assert(!existsSync(file), 'An incomplete archive is never published');
      assert.match(args.join(' '), /-U trading_backup/);
      writeFileSync(options.stdio[1], body);
    } else {
      assert(args.includes('--list'));
      assert.deepEqual(readFileSync(options.stdio[0]), body);
    }
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(readFileSync(file), body);
  assert.equal(
    readFileSync(file + '.sha256', 'utf8'),
    createHash('sha256').update(body).digest('hex') + '\n',
  );
  assert.deepEqual(readdirSync(dir).sort(), ['test.dump', 'test.dump.sha256']);
  assert.throws(
    () => backup(file, () => assert.fail('Must refuse before Docker')),
    /already exists/,
  );
});

for (const failure of ['dump', 'empty', 'unreadable']) {
  test(`failed ${failure} backup leaves no completed archive or partial file`, (t) => {
    const { dir, file } = fixture(t);
    assert.throws(() =>
      backup(file, (args, options) => {
        if (args.some((arg) => arg.includes('pg_dump'))) {
          if (failure === 'dump') throw new Error('dump failed');
          if (failure !== 'empty') writeFileSync(options.stdio[1], body);
        } else throw new Error('archive unreadable');
      }),
    );
    assert.deepEqual(readdirSync(dir), []);
  });
}

function archive(file) {
  writeFileSync(file, body);
  writeFileSync(file + '.sha256', createHash('sha256').update(body).digest('hex') + '\n');
}

test('restore validates archive, refuses unsafe targets and detects corruption before mutation', (t) => {
  const { file } = fixture(t);
  archive(file);
  const noDocker = () => assert.fail('Must refuse before Docker');
  for (const name of [
    '',
    'trading_orders_app',
    'trading_orders_test',
    'trading_orders_restore_bad;DROP',
  ])
    assert.throws(() => restore(file, name, noDocker), /new trading_orders_restore/);
  writeFileSync(file, 'damaged');
  assert.throws(() => restore(file, 'trading_orders_restore_check', noDocker), /checksum mismatch/);
});

test('existing restore target is refused without pg_restore or grants', (t) => {
  const { file } = fixture(t);
  archive(file);
  const calls = [];
  assert.throws(
    () =>
      restore(file, 'trading_orders_restore_check', (args) => {
        calls.push(args);
        if (args.includes('--list')) return;
        assert(args.some((arg) => arg.includes('createdb')));
        throw new Error('database already exists');
      }),
    /already exists/,
  );
  assert.equal(calls.length, 2);
});

test('isolated restore imports in one transaction, reapplies grants and checks relations', (t) => {
  const { file } = fixture(t);
  archive(file);
  const calls = [];
  restore(file, 'trading_orders_restore_check', (args, options) => {
    calls.push(args);
    if (args.some((arg) => arg.includes('pg_restore')) && !args.includes('--list')) {
      assert.deepEqual(readFileSync(options.stdio[0]), body);
      assert.match(args.join(' '), /--role=trading_migrator --exit-on-error --single-transaction/);
      assert(!args.join(' ').includes('--clean'));
    }
    if (args.some((arg) => arg.includes('psql'))) {
      assert.match(readFileSync(options.stdio[0], 'utf8'), /Restored ownership/);
      assert.equal(args.at(-1), 'trading_orders_restore_check');
    }
  });
  assert.equal(calls.length, 5);
  assert(calls[3].includes('POSTGRES_DB=trading_orders_restore_check'));
});

test('failed restored relation check is propagated', (t) => {
  const { file } = fixture(t);
  archive(file);
  assert.throws(
    () =>
      restore(file, 'trading_orders_restore_check', (args) => {
        if (args.some((arg) => arg.includes('psql'))) throw new Error('invalid relations');
      }),
    /invalid relations/,
  );
});
