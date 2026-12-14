import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { docker, compose, backup, restore, containerExitCode } from './database.mjs';
import process from 'node:process';
import { URL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { assertCiStack } from './ci-stack.mjs';

// Failure injection is permitted only on the disposable CI project.
assertCiStack(compose);
rmSync('tmp/ci/verification.json', { force: true });
rmSync('tmp/ci/restore-check.dump', { force: true });
rmSync('tmp/ci/restore-check.dump.sha256', { force: true });
const origin = 'http://localhost:4000';
let cookie = '';
let phase = 'initial operations';
function progress(next) {
  phase = next;
  process.stdout.write('Stack verification: ' + phase + '\n');
}
async function request(path, options = {}) {
  // Desktop port forwarding can reset a connection when the proxy is recreated.
  // Do not reuse sockets across stack shutdowns or automatically retry writes.
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await globalThis.fetch(origin + path, {
        ...options,
        headers: { Cookie: cookie, Connection: 'close', ...options.headers },
        signal: globalThis.AbortSignal.timeout(10_000),
      });
      const next = response.headers.get('set-cookie');
      if (next) cookie = next.split(';')[0];
      return response;
    } catch {
      if ((options.method ?? 'GET') !== 'GET' || attempt >= 4)
        throw new Error('HTTP probe transport failed during ' + phase);
      await delay(250);
    }
  }
}
const csrf = async () => (await (await request('/api/auth/csrf')).json()).token;
const post = async (path, data, key) =>
  request(path, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      'X-CSRF-Token': await csrf(),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: JSON.stringify(data),
  });
assert.equal(
  (await post('/api/auth/login', { login: 'demo-b', password: process.env['DEMO_B_PASSWORD'] }))
    .status,
  200,
);
const key = randomUUID();
const input = { symbol: 'AAPL.US', side: 'BUY', size: 0.01, openPrice: 1.1 };
const created = await post('/api/orders', input, key);
assert.equal(created.status, 201);
const saved = await created.json();
const closureKey = randomUUID();
const close = await post(`/api/orders/${saved.data.id}/close`, { closePrice: 1.2 }, closureKey);
assert.equal(close.status, 201);
const savedClosure = await close.json();

const sql = (query, name = 'trading_orders_test') =>
  docker([
    'exec',
    '-T',
    'db',
    'sh',
    '-ec',
    'psql -X -U "$POSTGRES_USER" -d "$1" -v ON_ERROR_STOP=1 -tA -c "$2"',
    'sh',
    name,
    query,
  ]).trim();
const fingerprintSql = `SELECT json_build_object(${['users', 'orders', 'order_closures', 'order_creations', 'order_closure_operations', 'sessions'].map((table) => `'${table}', (SELECT md5(coalesce(string_agg(to_jsonb(t)::text, '' ORDER BY to_jsonb(t)::text), '')) FROM ${table} t)`).join(',')})::text`;
const before = sql(fingerprintSql);
progress('service restart');
docker(['restart', 'api', 'ssr']);
docker(['up', '-d', '--wait', '--wait-timeout', '120']);
assert.equal((await request('/api/auth/me')).status, 200, 'Session survives service restart');
assert.deepEqual(
  await (await post('/api/orders', input, key)).json(),
  saved,
  'Original idempotent result survives restart',
);
assert.equal(sql(fingerprintSql), before);
progress('stack shutdown and restart');
docker(['down']);
docker(['up', '-d', '--wait', '--wait-timeout', '180']);
assert.equal((await request('/api/auth/me')).status, 200, 'Session survives stack shutdown');
assert.equal(sql(fingerprintSql), before);
progress('repeat migration');
docker(['run', '--rm', '--no-deps', 'migrate']);
assert.equal(sql(fingerprintSql), before, 'Repeated migrate deploy preserves data');
// A second independent browser session acknowledges its final write immediately
// before maintenance. Stop/drain both HTTP and websocket writers before dumping.
const firstCookie = cookie;
cookie = '';
assert.equal(
  (await post('/api/auth/login', { login: 'demo-b', password: process.env['DEMO_B_PASSWORD'] }))
    .status,
  200,
);
assert.notEqual(cookie, firstCookie, 'Clients have independent sessions');
const lastKey = randomUUID();
const lastCreated = await post('/api/orders', input, lastKey);
assert.equal(lastCreated.status, 201);
const lastSaved = await lastCreated.json();
cookie = firstCookie;
progress('drained backup and isolated restore');
docker(['stop', '--timeout', '30', 'proxy', 'ssr', 'api']);
const drained = sql(fingerprintSql);
const file = backup('tmp/ci/restore-check.dump');
const name = 'trading_orders_restore_ci';
restore(file, name);
assert.equal(
  sql(fingerprintSql, name),
  drained,
  'Backup restores owners, relations, operation results and sessions',
);
assert.equal(
  sql(`SELECT count(*) FROM orders WHERE id=${Number(lastSaved.data.id)}`, name),
  '1',
  'Last acknowledged write from the second client survives backup and restore',
);
assert.equal(
  sql(
    "SELECT count(*) FROM pg_constraint WHERE connamespace='public'::regnamespace AND NOT convalidated",
    name,
  ),
  '0',
);
// Exercise the restored constraints, rather than only checking catalog flags.
sql(
  `DO $$ BEGIN BEGIN UPDATE orders SET size=-1 WHERE id=${Number(saved.data.id)}; RAISE EXCEPTION 'missing check'; EXCEPTION WHEN check_violation THEN NULL; END; BEGIN UPDATE orders SET user_id=-1 WHERE id=${Number(saved.data.id)}; RAISE EXCEPTION 'missing foreign key'; EXCEPTION WHEN foreign_key_violation OR restrict_violation THEN NULL; END; END $$`,
  name,
);
const restoredUrl = new URL(process.env['DATABASE_URL']);
assert.equal(restoredUrl.hostname, 'db');
assert.equal(restoredUrl.pathname, '/trading_orders_test');
restoredUrl.pathname = '/' + name;
writeFileSync(
  'tmp/ci/restore-readback.yaml',
  JSON.stringify({ services: { api: { environment: { DATABASE_URL: restoredUrl.href } } } }),
);
docker([
  '-f',
  'tmp/ci/restore-readback.yaml',
  'up',
  '-d',
  '--no-deps',
  '--force-recreate',
  '--wait',
  '--wait-timeout',
  '120',
  'api',
  'ssr',
]);
docker(['up', '-d', '--no-deps', '--force-recreate', '--wait', 'proxy']);
assert.equal((await request('/api/auth/me')).status, 200, 'Restored session authenticates');
assert.deepEqual(
  await (await request('/api/orders/operations/' + key)).json(),
  saved,
  'Restored creation result is readable over HTTP',
);
assert.deepEqual(
  await (await request(`/api/orders/${saved.data.id}/close/operations/${closureKey}`)).json(),
  savedClosure,
  'Restored closure result is readable over HTTP',
);
docker([
  'up',
  '-d',
  '--no-deps',
  '--force-recreate',
  '--wait',
  '--wait-timeout',
  '120',
  'api',
  'ssr',
]);
docker(['up', '-d', '--no-deps', '--force-recreate', '--wait', 'proxy']);
progress('database outage');
docker(['stop', 'db']);
assert.equal((await request('/api/health/ready')).status, 503);
assert.equal((await request('/api/health/live')).status, 200);
docker(['up', '-d', '--wait', 'db']);

progress('controlled SQL migration failure');
// Run an actually invalid SQL migration in a NEW CI-only database. Its failed
// migration history never contaminates the application's test database.
docker([
  'exec',
  '-T',
  'db',
  'sh',
  '-ec',
  'createdb -U "$POSTGRES_USER" --owner=trading_migrator trading_orders_migration_failure',
]);
docker([
  'run',
  '--rm',
  '--no-deps',
  '-e',
  'POSTGRES_DB=trading_orders_migration_failure',
  'database-access',
]);
const failureUrl = new URL(process.env['MIGRATION_DATABASE_URL']);
assert.equal(failureUrl.hostname, 'db');
assert.equal(failureUrl.pathname, '/trading_orders_test');
failureUrl.pathname = '/trading_orders_migration_failure';
// A single invalid statement lets Prisma persist its failure diagnostics. An
// explicit BEGIN leaves its metadata connection aborted and masks SQLSTATE.
const failureSql = 'SELECT 1/0;';
const failureChecksum = createHash('sha256').update(failureSql).digest('hex');
const failMigration = `
const fs = require('node:fs');
fs.cpSync('/app/api/prisma/migrations', '/tmp/ci-migrations', { recursive: true });
fs.mkdirSync('/tmp/ci-migrations/20300101000000_ci_failure');
fs.writeFileSync('/tmp/ci-migrations/20300101000000_ci_failure/migration.sql', ${JSON.stringify(failureSql)});
fs.writeFileSync('/tmp/ci-prisma.config.mjs', "export default { schema: '/app/api/prisma/schema.prisma', migrations: { path: '/tmp/ci-migrations' }, datasource: { url: process.env.DATABASE_URL } };");
// Raw Prisma errors may contain connection details. Only DB history is inspected.
const result = require('node:child_process').spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy', '--config', '/tmp/ci-prisma.config.mjs'], { stdio: 'pipe', encoding: 'utf8' });
const output = (result.stdout ?? '') + (result.stderr ?? '');
if (result.status === 1 && output.includes('P3018') && output.includes('20300101000000_ci_failure') && output.includes('22012') && output.includes('division by zero')) {
  process.stdout.write('CI_EXPECTED_SQL_FAILURE_22012' + String.fromCharCode(10));
} else {
  process.stdout.write('CI_UNEXPECTED_MIGRATION_FAILURE' + String.fromCharCode(10));
}
process.exit(result.status ?? 1);
`;
writeFileSync(
  'tmp/ci/failing-migration.yaml',
  JSON.stringify({
    services: {
      migrate: {
        environment: { DATABASE_URL: failureUrl.href },
        command: ['node', '-e', failMigration],
      },
    },
  }),
);
docker(['stop', 'proxy', 'ssr', 'api']);
const mainBeforeFailure = sql(fingerprintSql);
const migrationHistorySql = `SELECT md5(string_agg(to_jsonb(t)::text, '' ORDER BY id)) FROM _prisma_migrations t`;
const mainHistoryBeforeFailure = sql(migrationHistorySql);
let refused = false;
try {
  docker(['-f', 'tmp/ci/failing-migration.yaml', 'up', '-d', '--force-recreate', 'migrate', 'api']);
} catch (error) {
  assert.equal(error.exitCode, 1, 'Expected a Compose dependency failure, not a launch error');
  refused = true;
}
assert(refused, 'Failed migration must fail Compose');
assert.equal(containerExitCode('migrate'), 1, 'Prisma migrate container itself must fail');
const migrationOutput = docker(['logs', '--no-color', '--no-log-prefix', 'migrate']);
assert(
  migrationOutput.split(/\r?\n/).includes('CI_EXPECTED_SQL_FAILURE_22012'),
  'Container reached the intended SQL failure; configuration/Compose errors are rejected',
);
assert.equal(
  sql(
    `SELECT count(*) FROM _prisma_migrations
  WHERE migration_name='20300101000000_ci_failure' AND finished_at IS NULL
    AND rolled_back_at IS NULL AND applied_steps_count=0 AND checksum='${failureChecksum}'
    AND logs LIKE '%22012%' AND logs LIKE '%division by zero%'`,
    'trading_orders_migration_failure',
  ),
  '1',
  'The exact injected migration has an unfinished failure history entry',
);
assert.equal(sql(fingerprintSql), mainBeforeFailure, 'Main application data is untouched');
assert.equal(
  sql(migrationHistorySql),
  mainHistoryBeforeFailure,
  'Main migration history is untouched',
);
const running = docker(['ps', '--status', 'running', '--services']);
assert(!running.split(/\r?\n/).includes('api'), 'API must remain stopped');
docker(['up', '-d', '--force-recreate', '--wait', '--wait-timeout', '180']);
assert.equal((await request('/api/auth/me')).status, 200);
// Remove only the test record; all pre-existing fixtures remain.
sql(`DELETE FROM orders WHERE id=${Number(saved.data.id)}`);
sql(`DELETE FROM orders WHERE id=${Number(lastSaved.data.id)}`);
progress('verified HTTPS and WSS');
await (await import('./verify-tls.mjs')).verifyTls();
progress('passed');
writeFileSync(
  'tmp/ci/verification.json',
  JSON.stringify({
    restart: true,
    sessions: true,
    idempotency: true,
    restore: true,
    databaseOutage: true,
    migrationGate: true,
    runtimePrivileges: true,
    lastAcknowledgedWriteRestored: true,
    localHttpsAndWss: true,
  }) + '\n',
);
