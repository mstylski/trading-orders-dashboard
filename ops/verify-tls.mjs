import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHmac, randomUUID, X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request as httpsRequest } from 'node:https';
import { resolve } from 'node:path';
import process from 'node:process';
import { setTimeout, clearTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';
import { assertCiStack } from './ci-stack.mjs';
import { compose, docker } from './database.mjs';

const origin = 'https://localhost:4443';

// Node verifies the localhost certificate's hostname and its chain against this
// agent's explicit CA. No global trust store or certificate bypass is changed.
export function tlsRequest(agent, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolveResponse, reject) => {
    const request = httpsRequest(
      origin + path,
      { agent, method, headers, family: 4, signal: globalThis.AbortSignal.timeout(10_000) },
      (response) => {
        const chunks = [];
        let bytes = 0;
        response.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 8 * 1024 * 1024) response.destroy(new Error('TLS response too large.'));
          else chunks.push(chunk);
        });
        response.on('error', () => reject(new Error('TLS response failed.')));
        response.on('end', () =>
          resolveResponse({
            status: response.statusCode,
            headers: response.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    // Transport errors can retain request objects containing private headers.
    request.on('error', () => reject(new Error('Verified HTTPS request failed.')));
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function waiter(socket, event) {
  let listener;
  let timer;
  const cancel = () => {
    clearTimeout(timer);
    socket.off(event, listener);
  };
  const promise = new Promise((resolveEvent, reject) => {
    listener = (value) => {
      cancel();
      resolveEvent(value);
    };
    timer = setTimeout(() => {
      cancel();
      reject(new Error('TLS socket event timed out: ' + event));
    }, 10_000);
    socket.once(event, listener);
  });
  // The HTTP mutation can fail before its corresponding event is awaited.
  promise.catch(() => {});
  return { promise, cancel };
}

async function copyPublicCa(path) {
  const id = docker(['ps', '-q', 'proxy']).trim();
  assert(/^[a-f0-9]{12,64}$/.test(id), 'Expected the isolated Caddy container');
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = spawnSync(
      'docker',
      ['cp', `${id}:/data/caddy/pki/authorities/local/root.crt`, path],
      { encoding: 'utf8', windowsHide: true },
    );
    if (!result.error && result.status === 0) {
      const ca = readFileSync(path);
      assert(new X509Certificate(ca).ca, 'Expected a public local CA certificate');
      return ca;
    }
    await delay(200);
  }
  throw new Error('Caddy did not issue its local CA certificate.');
}

export async function verifyTls() {
  rmSync('tmp/ci/tls-verification.json', { force: true });
  assertCiStack(compose);
  assert(process.env['DEMO_B_PASSWORD'], 'Requires isolated CI demo credentials');
  assert(process.env['SESSION_SECRET'], 'Requires the isolated CI session secret');
  mkdirSync('tmp/ci', { recursive: true, mode: 0o700 });
  const override = 'tmp/ci/tls.yaml';
  const caPath = resolve('tmp/ci/local-root.crt');
  writeFileSync(
    override,
    JSON.stringify({
      services: {
        api: { environment: { NODE_ENV: 'production', APP_ORIGINS: origin } },
        // Caddy uses its internal CA for localhost, without a public ACME request.
        proxy: {
          environment: { CADDY_ADDRESS: 'localhost' },
          ports: ['127.0.0.1:4443:443'],
        },
      },
    }),
    { mode: 0o600 },
  );
  const sockets = new Set();
  const sessionDigests = new Set();
  const createKey = randomUUID();
  const rejectedKeys = [randomUUID(), randomUUID()];
  const closureKey = randomUUID();
  let ownerId;
  let agent;
  let failure;
  try {
    docker([
      '-f',
      override,
      'up',
      '-d',
      '--no-deps',
      '--force-recreate',
      '--wait',
      '--wait-timeout',
      '120',
      'api',
      'ssr',
      'proxy',
    ]);
    const ca = await copyPublicCa(caPath);
    agent = new Agent({ ca, rejectUnauthorized: true, keepAlive: true });
    for (const path of ['/api/health/ready', '/api/health/live', '/health/ready'])
      assert.equal((await tlsRequest(agent, path)).status, 200, 'HTTPS readiness: ' + path);
    const html = await tlsRequest(agent, '/');
    assert.equal(html.status, 200);
    assert(html.text.includes('<app-root'), 'SSR HTML is served through verified HTTPS');

    function client() {
      const state = { cookie: '', token: '', user: undefined };
      async function send(path, options = {}) {
        const response = await tlsRequest(agent, path, {
          ...options,
          headers: { Cookie: state.cookie, ...options.headers },
        });
        for (const cookie of response.headers['set-cookie'] ?? []) {
          state.cookie = cookie.split(';')[0];
          const value = /^trading\.sid=([\w-]{43})$/.exec(state.cookie)?.[1];
          assert(value, 'Expected the session cookie');
          sessionDigests.add(
            createHmac('sha256', process.env['SESSION_SECRET']).update(value).digest('hex'),
          );
          // Record the cookie for cleanup even when its security flags are wrong.
          assert(/;\s*Secure(?:;|$)/i.test(cookie), 'Production session cookie requires Secure');
          assert(/;\s*HttpOnly(?:;|$)/i.test(cookie), 'Session cookie requires HttpOnly');
        }
        return response;
      }
      async function post(path, value, key, extraHeaders = {}) {
        return send(path, {
          method: 'POST',
          headers: {
            Origin: origin,
            'Content-Type': 'application/json',
            'X-CSRF-Token': state.token,
            ...(key ? { 'Idempotency-Key': key } : {}),
            ...extraHeaders,
          },
          body: JSON.stringify(value),
        });
      }
      async function login() {
        const challenge = await send('/api/auth/csrf');
        assert.equal(challenge.status, 200);
        state.token = JSON.parse(challenge.text).token;
        const anonymous = state.cookie;
        const loggedIn = await post('/api/auth/login', {
          login: 'demo-b',
          password: process.env['DEMO_B_PASSWORD'],
        });
        assert.equal(loggedIn.status, 200, 'Login through verified HTTPS');
        assert(state.cookie !== anonymous, 'Login rotates the secure session');
        state.user = JSON.parse(loggedIn.text);
        const renewed = await send('/api/auth/csrf');
        assert.equal(renewed.status, 200);
        state.token = JSON.parse(renewed.text).token;
        assert.equal((await send('/api/auth/me')).status, 200);
      }
      return { state, send, post, login };
    }
    const first = client();
    const second = client();
    await first.login();
    await second.login();
    assert(first.state.cookie !== second.state.cookie, 'Two independent secure sessions');
    assert.equal(first.state.user.id, second.state.user.id);
    ownerId = first.state.user.id;
    assert(Number.isSafeInteger(ownerId) && ownerId > 0);
    const input = { symbol: 'AAPL.US', side: 'BUY', size: 0.01, openPrice: 1.1 };
    assert.equal(
      (
        await first.post('/api/orders', input, rejectedKeys[0], {
          'X-CSRF-Token': 'invalid',
        })
      ).status,
      403,
      'Invalid CSRF is refused over HTTPS',
    );
    assert.equal(
      (
        await first.post('/api/orders', input, rejectedKeys[1], {
          Origin: 'https://foreign.example',
        })
      ).status,
      403,
      'Foreign Origin is refused over HTTPS',
    );

    function socketFor(session, socketOrigin = origin) {
      const socket = io(origin + '/orders', {
        path: '/api/orders-socket',
        transports: ['websocket'],
        autoConnect: false,
        reconnection: false,
        timeout: 10_000,
        ca,
        rejectUnauthorized: true,
        family: 4,
        extraHeaders: { origin: socketOrigin, cookie: session.state.cookie },
        auth: { csrfToken: session.state.token, expectedOwnerId: session.state.user.id },
      });
      sockets.add(socket);
      return socket;
    }
    async function connect(socket) {
      // Socket.IO's timeout bounds its transport opening, not every namespace
      // admission path. Also bound the wait for the namespace CONNECT packet.
      const ready = waiter(socket, 'connect');
      let failed;
      const rejected = new Promise((_, reject) => {
        failed = () => reject(new Error('Verified WSS connection failed.'));
        socket.once('connect_error', failed);
      });
      try {
        socket.connect();
        await Promise.race([ready.promise, rejected]);
      } finally {
        ready.cancel();
        socket.off('connect_error', failed);
      }
      assert.equal(socket.io.engine.transport.name, 'websocket');
      assert.equal(socket.io.engine.opts.secure, true, 'Socket.IO uses WSS');
    }
    const otherOrigin = socketFor(first, 'https://foreign.example');
    const rejected = waiter(otherOrigin, 'connect_error');
    otherOrigin.connect();
    try {
      assert.equal((await rejected.promise).data?.code, 'ORIGIN_FORBIDDEN');
    } finally {
      rejected.cancel();
      otherOrigin.disconnect();
    }
    const firstSocket = socketFor(first);
    const secondSocket = socketFor(second);
    await Promise.all([connect(firstSocket), connect(secondSocket)]);
    const delivered = [];
    secondSocket.on('orders.changed', (event) => delivered.push(event));
    async function mutationWithEvents(mutate) {
      const events = [
        waiter(firstSocket, 'orders.changed'),
        waiter(secondSocket, 'orders.changed'),
      ];
      try {
        const response = await mutate();
        assert.equal(response.status, 201);
        const received = await Promise.all(events.map((event) => event.promise));
        assert.deepEqual(received[0], received[1], 'Both secure owner sessions see the commit');
        assert.equal(received[0].schemaVersion, 1);
        assert.match(received[0].eventId, /^[0-9a-f-]{36}$/);
        return JSON.parse(response.text);
      } finally {
        for (const event of events) event.cancel();
      }
    }
    const created = await mutationWithEvents(() => first.post('/api/orders', input, createKey));
    const id = created.data.id;
    assert(Number.isSafeInteger(id) && id > 0);
    const closed = await mutationWithEvents(() =>
      first.post(`/api/orders/${id}/close`, { closePrice: 1.2 }, closureKey),
    );
    for (const [response, expected, status] of [
      [await first.post('/api/orders', input, createKey), created, 201],
      [await first.post(`/api/orders/${id}/close`, { closePrice: 1.2 }, closureKey), closed, 201],
      [await second.send('/api/orders/operations/' + createKey), created, 201],
      [await second.send(`/api/orders/${id}/close/operations/${closureKey}`), closed, 200],
    ]) {
      assert.equal(response.status, status);
      assert.deepEqual(
        JSON.parse(response.text),
        expected,
        'Original operation is replayable over TLS',
      );
    }
    await delay(200);
    assert.equal(delivered.length, 2, 'Replays publish no additional WSS invalidations');
  } catch (error) {
    failure = error;
  } finally {
    for (const socket of sockets) socket.disconnect();
    agent?.destroy();
    try {
      const cleanup = [];
      if (Number.isSafeInteger(ownerId) && ownerId > 0)
        cleanup.push(`DELETE FROM orders WHERE user_id=${ownerId} AND id IN
        (SELECT order_id FROM order_creations WHERE user_id=${ownerId}
          AND key IN (${[createKey, ...rejectedKeys].map((key) => `'${key}'`).join(',')}))`);
      if (sessionDigests.size)
        cleanup.push(`DELETE FROM sessions WHERE digest IN
        (${[...sessionDigests].map((digest) => `'${digest}'`).join(',')})`);
      if (cleanup.length)
        docker([
          'exec',
          '-T',
          'db',
          'sh',
          '-ec',
          'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "$1"',
          'sh',
          'BEGIN; ' + cleanup.join('; ') + '; COMMIT;',
        ]);
    } catch {
      failure ??= new Error('TLS smoke could not remove its test records.');
    }
    try {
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
        'proxy',
      ]);
    } catch {
      failure ??= new Error('TLS smoke could not restore the HTTP configuration.');
    }
    rmSync(override, { force: true });
    rmSync(caPath, { force: true });
  }
  if (failure) throw failure;
  writeFileSync(
    'tmp/ci/tls-verification.json',
    JSON.stringify({
      environment: 'isolated-local-ca',
      trustedHttps: true,
      secureHttpOnlyCookie: true,
      csrf: true,
      foreignOrigin: true,
      wssTwoClients: true,
      createCloseReplay: true,
      testRecordsRemoved: true,
      httpConfigurationRestored: true,
    }) + '\n',
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await verifyTls();
