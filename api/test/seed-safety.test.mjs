import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import process from 'node:process';
import { describe, it } from 'node:test';

const { assertDevelopmentSeed } = createRequire(import.meta.url)('../prisma/seed-safety.ts');
const confirmation = 'replace-development-snapshot';
const secret = 'seed-secret-never-print';
const local = `postgresql://test:${secret}@127.0.0.1:5432/trading_orders_test`;
const configured = { DATABASE_URL: local, ALLOW_DESTRUCTIVE_SEED: confirmation };

describe('Destructive seed safety (no database connection)', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    for (const database of ['trading_orders_prisma_dev', 'trading_orders_test']) {
      it(`allows explicitly confirmed ${database} on ${host}`, () => {
        const url = `postgres://test:${secret}@${host}:5432/${database}?sslmode=disable&application_name=seed`;
        assert.equal(assertDevelopmentSeed({ ...configured, DATABASE_URL: url }), url);
      });
    }
  }

  for (const overrides of [
    { ALLOW_DESTRUCTIVE_SEED: undefined },
    { ALLOW_DESTRUCTIVE_SEED: 'true' },
    { ALLOW_DESTRUCTIVE_SEED: 'replace-development-snapshot ' },
    { NODE_ENV: 'production' },
    { DATABASE_URL: undefined },
    { DATABASE_URL: 'invalid' },
    { DATABASE_URL: local.replace('trading_orders_test', 'trading_orders_app') },
    { DATABASE_URL: local.replace('trading_orders_test', 'trading_orders_production') },
    { DATABASE_URL: local.replace('127.0.0.1', 'production.example') },
    { DATABASE_URL: local.replace('127.0.0.1', 'db') },
    { DATABASE_URL: local.replace('127.0.0.1', 'localhost.production.example') },
    { DATABASE_URL: local.replace('postgresql:', 'https:') },
    { DATABASE_URL: local.replace(secret, secret + '%FF') },
    { DATABASE_URL: local + '#ignored' },
    ...[
      'database=trading_orders_app',
      '%64atabase=trading_orders_app',
      'host=production.example',
      'hostaddr=10.0.0.1',
      'port=5433',
      'user=admin',
      'password=other',
      'connectionString=postgresql%3A%2F%2Fproduction.example%2Ftrading_orders_app',
      'options=-csearch_path%3Dpublic',
      'schema=public',
      'application_name=seed&host=production.example',
    ].map((query) => ({ DATABASE_URL: local + '?' + query })),
  ]) {
    it(`rejects unsafe seed configuration ${JSON.stringify(overrides).replaceAll(secret, '[secret]')}`, () => {
      assert.throws(
        () => assertDevelopmentSeed({ ...configured, ...overrides }),
        (error) => {
          assert.match(error.message, /^Destructive seed refused\./);
          assert(!error.message.includes(secret));
          return true;
        },
      );
    });
  }

  it('the seed entry point refuses a production database before passwords or connection', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'api/prisma/seed.ts'], {
      env: {
        ...process.env,
        ...configured,
        DATABASE_URL: local.replace('trading_orders_test', 'trading_orders_app'),
        NODE_ENV: 'development',
        DEMO_A_PASSWORD: '',
        DEMO_B_PASSWORD: '',
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Destructive seed refused\./);
    assert.equal(result.stdout, '');
    assert(!result.stderr.includes(secret));
    assert(!result.stderr.includes('Seed failed.'));
  });
});
