import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { createApi } from '../../dist/api/src/create-api.js';

function configure(testContext, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    testContext.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

const marker = randomBytes(16).toString('hex');
const valid = {
  NODE_ENV: 'production',
  SESSION_SECRET: randomBytes(32).toString('base64url'),
  APP_ORIGINS: 'https://dashboard.example',
  DATABASE_URL: 'postgresql://127.0.0.1/trading_orders_test',
};

for (const [label, overrides, expected] of [
  ['missing session secret', { SESSION_SECRET: '' }, /SESSION_SECRET/],
  ['blank session secret', { SESSION_SECRET: ' '.repeat(48) }, /SESSION_SECRET/],
  ['missing production origins', { APP_ORIGINS: '' }, /APP_ORIGINS/],
  ['insecure production origins', { APP_ORIGINS: 'http://dashboard.example' }, /HTTPS/],
  ['invalid application origin', { APP_ORIGINS: marker }, /APP_ORIGINS/],
  ['missing database URL', { DATABASE_URL: '' }, /DATABASE_URL/],
  ['invalid database URL', { DATABASE_URL: marker }, /DATABASE_URL/],
  [
    'malformed database credential encoding',
    { DATABASE_URL: `postgresql://user:${marker}%FF@127.0.0.1/trading_orders_test` },
    /DATABASE_URL/,
  ],
]) {
  test(`API refuses ${label} at startup without disclosing the malformed input`, async (context) => {
    configure(context, { ...valid, ...overrides });
    await assert.rejects(createApi({ abortOnError: false, logger: false }), (error) => {
      assert.match(error.message, expected);
      assert.ok(!inspect(error).includes(marker), 'Configuration input leaked in an error');
      return true;
    });
  });
}
