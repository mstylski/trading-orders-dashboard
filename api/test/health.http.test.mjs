import 'dotenv/config';
import assert from 'node:assert/strict';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { createApi } from '../../dist/api/src/create-api.js';

test('health separates liveness from bounded readiness and logs no credentials or operation URL keys', async (context) => {
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const previous = process.env['DATABASE_URL'];
  process.env['DATABASE_URL'] =
    `postgresql://test:PRIVATE_DATABASE_PASSWORD@127.0.0.1:${port}/unavailable`;
  const app = await createApi({ logger: false, abortOnError: false });
  const lines = [];
  const original = process.stdout.write.bind(process.stdout);
  context.mock.method(process.stdout, 'write', (chunk, ...args) => {
    lines.push(String(chunk));
    return original(chunk, ...args);
  });
  try {
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const id = randomUUID();
    const live = await globalThis.fetch(base + '/health/live', { headers: { 'X-Request-ID': id } });
    assert.equal(live.status, 200);
    assert.equal(live.headers.get('x-request-id'), id);
    const start = globalThis.performance.now();
    const ready = await globalThis.fetch(base + '/health/ready');
    assert.equal(ready.status, 503);
    assert(globalThis.performance.now() - start < 4500);
    const body = await ready.text();
    assert(!/PRIVATE|postgres|ECONN|password/i.test(body));
    const operationKey = randomUUID();
    const denied = await globalThis.fetch(base + '/orders/operations/' + operationKey, {
      headers: {
        'X-Request-ID': 'untrusted/arbitrary',
        Cookie: 'trading.sid=PRIVATE_COOKIE',
        'X-CSRF-Token': 'PRIVATE_CSRF',
      },
    });
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
    const logs = lines.join('');
    assert(logs.includes('/orders/operations/:key'));
    assert(!logs.includes(operationKey));
    assert(!logs.includes('PRIVATE_'));
  } finally {
    await app.close();
    if (previous === undefined) delete process.env['DATABASE_URL'];
    else process.env['DATABASE_URL'] = previous;
  }
});
