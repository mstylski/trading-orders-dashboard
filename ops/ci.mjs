import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import console from 'node:console';
import { CI_COMPOSE_ARGS } from './ci-stack.mjs';

const token = () => randomBytes(32).toString('hex');
const password = token();
const migratorPassword = token();
const runtimePassword = token();
const env = {
  ...process.env,
  NODE_ENV: 'test',
  DOTENV_CONFIG_PATH: 'ops/empty.env',
  API_ORIGIN: 'http://127.0.0.1:3100',
  TRUSTED_PROXIES: 'loopback',
  EDGE_TRUSTED_PROXIES: '',
  API_IMAGE: 'trading-orders-api:ci',
  SSR_IMAGE: 'trading-orders-ssr:ci',
  MIGRATE_IMAGE: 'trading-orders-migrate:ci',
  POSTGRES_DB: 'trading_orders_test',
  POSTGRES_PASSWORD: password,
  POSTGRES_USER: 'trading_admin',
  MIGRATOR_PASSWORD: migratorPassword,
  RUNTIME_PASSWORD: runtimePassword,
  BACKUP_PASSWORD: token(),
  MIGRATION_DATABASE_URL: `postgresql://trading_migrator:${migratorPassword}@db:5432/trading_orders_test`,
  DATABASE_URL: `postgresql://trading_runtime:${runtimePassword}@db:5432/trading_orders_test`,
  TEST_DATABASE_URL: `postgresql://trading_admin:${password}@127.0.0.1:55433/trading_orders_test`,
  TEST_RUNTIME_DATABASE_URL: `postgresql://trading_runtime:${runtimePassword}@127.0.0.1:55433/trading_orders_test`,
  SESSION_SECRET: token(),
  DEMO_A_PASSWORD: token(),
  DEMO_B_PASSWORD: token(),
  APP_ORIGINS: 'http://localhost:4000',
  HTTP_PORT: '4000',
  PROXY_IP: '172.30.13.10',
  SSR_IP: '172.30.13.11',
  E2E_CONTAINER: '1',
};
const compose = CI_COMPOSE_ARGS;
function run(command, args, extra = {}) {
  const result = spawnSync(command, args, {
    env: { ...env, ...extra },
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error || result.status !== 0)
    throw new Error('Required check failed: ' + command + ' ' + args[0]);
}
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// Node's spawn on Windows cannot invoke .cmd without a shell. Use npm's JS CLI.
const npmCli = process.env['npm_execpath'];
function task(name, ...args) {
  if (npmCli) run(process.execPath, [npmCli, 'run', name, ...args]);
  else run(npm, ['run', name, ...args]);
}
function commandStatus(result) {
  return {
    exitCode: Number.isInteger(result.status) ? result.status : null,
    signal: /^SIG[A-Z0-9]+$/.test(result.signal ?? '') ? result.signal : null,
    errorCode: /^E[A-Z0-9_]+$/.test(result.error?.code ?? '') ? result.error.code : null,
  };
}
const startedAt = new Date().toISOString();
mkdirSync('tmp/ci', { recursive: true });
// Failed retries must not upload successful verification reports from an older run.
for (const file of ['verification.json', 'tls-verification.json'])
  rmSync('tmp/ci/' + file, { force: true });
try {
  task('db:generate');
  task('ci:static');
  task('test:ops');
  run('docker', [...compose, 'up', '-d', '--wait', 'db']);
  task('db:test:setup');
  run('docker', [...compose, 'run', '--rm', '--no-deps', 'database-access']);
  run(process.execPath, ['ops/verify-database-access.mjs']);
  task('test', '--', '--watch=false');
  task('test:api');
  task('db:test:verify');
  // The legacy SQL exercises use their own schema/database on the CI server.
  run('docker', [
    ...compose,
    'exec',
    '-T',
    'db',
    'createdb',
    '-U',
    'trading_admin',
    'trading_orders',
  ]);
  for (const file of ['01-schema.sql', '02-seed.sql']) {
    run('docker', [
      ...compose,
      'exec',
      '-T',
      'db',
      'psql',
      '-U',
      'trading_admin',
      '-d',
      'trading_orders',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      '/workspace/db/init/' + file,
    ]);
  }
  // Use the server's own psql; local CI needs no host PostgreSQL installation.
  run(process.execPath, ['db/tests/run.mjs', '--ci-docker']);
  task('build:api');
  task('build');
  // Compose's Bake backend can build services concurrently even when its
  // parallel limit is one. Keep peak local disk/memory usage bounded explicitly.
  for (const service of ['migrate', 'api', 'ssr']) run('docker', [...compose, 'build', service]);
  run('docker', [...compose, 'up', '-d', '--wait', '--wait-timeout', '180']);
  run(process.execPath, ['ops/verify-database-access.mjs']);
  task('test:e2e:container');
  run(process.execPath, ['ops/verify-stack.mjs'], { STACK_COMPOSE_ARGS: JSON.stringify(compose) });
  task('db:test:verify');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  // Never collect resolved Compose config, env, DB dumps or browser traces.
  const logs = spawnSync('docker', [...compose, 'logs', '--no-color', '--tail', '200'], {
    env,
    encoding: 'utf8',
  });
  writeFileSync(
    'tmp/ci/containers.log',
    logs.status === 0
      ? (logs.stdout ?? '')
      : 'Container logs unavailable; see diagnostics.json for command status.\n',
  );
  const status = spawnSync('docker', [...compose, 'ps', '-a', '--format', 'json'], {
    env,
    encoding: 'utf8',
  });
  writeFileSync('tmp/ci/status.json', status.stdout ?? '');
  const cleanup = spawnSync('docker', [...compose, 'down', '-v', '--remove-orphans'], {
    env,
    stdio: 'inherit',
  });
  // Record process results without stderr/error messages, command arguments or
  // environment values: failed Docker startup must not produce empty evidence.
  writeFileSync(
    'tmp/ci/diagnostics.json',
    JSON.stringify(
      {
        startedAt,
        finishedAt: new Date().toISOString(),
        platform: process.platform,
        nodeVersion: process.version,
        checksPassed: !process.exitCode,
        success: !process.exitCode && !cleanup.error && cleanup.status === 0,
        commands: {
          containerLogs: commandStatus(logs),
          containerStatus: commandStatus(status),
          cleanup: commandStatus(cleanup),
        },
      },
      null,
      2,
    ) + '\n',
  );
  if (cleanup.error || cleanup.status !== 0) process.exitCode = 1;
}
