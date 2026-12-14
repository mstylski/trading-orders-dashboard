import 'reflect-metadata';
import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { setTimeout, clearTimeout } from 'node:timers';
import { after, before, describe, it } from 'node:test';
import { io } from 'socket.io-client';
import { createPrismaClient } from '../../dist/api/prisma/client.js';
import { createApi } from '../../dist/api/src/create-api.js';
import { OrdersChangesService } from '../../dist/api/src/orders/orders-changes.service.js';
import { SessionService } from '../../dist/api/src/auth/session.service.js';
import { assertLocalTestDatabase } from './support/database-safety.mjs';
import { fetchApi, origin, signIn } from './support/auth.mjs';

function once(socket, name) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(name, listener);
      reject(new Error('Timed out: ' + name));
    }, 4000);
    function listener(value) {
      clearTimeout(timer);
      resolve(value);
    }
    socket.once(name, listener);
  });
}

describe('Real orders gateway with PostgreSQL sessions and committed HTTP writes', () => {
  let app, base, db, a, b, symbol;
  const sockets = new Set();
  const sessions = [];
  const previous = {};
  const digest = (session) =>
    createHmac('sha256', process.env.SESSION_SECRET)
      .update(session.headers.cookie.split('=')[1])
      .digest('hex');

  before(async () => {
    const values = {
      DATABASE_URL: assertLocalTestDatabase(
        process.env.TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL,
      ).href,
      ORDERS_WS_SESSION_CHECK_SECONDS: '1',
      ORDERS_WS_MAX_ATTEMPTS: '100',
    };
    for (const [key, value] of Object.entries(values)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    db = createPrismaClient(assertLocalTestDatabase(process.env['TEST_DATABASE_URL']).href);
    app = await createApi({ logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    a = await login();
    b = await login('b');
    symbol = 'SOCKET_' + randomUUID();
    await db.instrument.create({ data: { symbol, contractType: 0 } });
  });

  after(async () => {
    for (const socket of sockets) socket.disconnect();
    if (base)
      for (const session of sessions)
        await fetchApi(base + '/auth/logout', { method: 'POST', headers: session.headers });
    await app?.close();
    if (db) {
      if (symbol) {
        await db.order.deleteMany({ where: { symbol } });
        await db.instrument.deleteMany({ where: { symbol } });
      }
      await db.$disconnect();
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function login(account = 'a') {
    const session = await signIn(base, account);
    sessions.push(session);
    return session;
  }
  function client(session, overrides = {}) {
    const socket = io(base + '/orders', {
      path: '/api/orders-socket',
      transports: ['websocket'],
      autoConnect: false,
      reconnection: false,
      timeout: 3000,
      extraHeaders: { origin, ...(session ? { cookie: session.headers.cookie } : {}) },
      auth: session
        ? { csrfToken: session.headers['x-csrf-token'], expectedOwnerId: session.user.id }
        : {},
      ...overrides,
    });
    sockets.add(socket);
    return socket;
  }
  async function connected(session, overrides) {
    const socket = client(session, overrides);
    const ready = once(socket, 'connect');
    socket.connect();
    await ready;
    return socket;
  }
  async function rejected(session, code, overrides) {
    const socket = client(session, overrides);
    const failed = once(socket, 'connect_error');
    socket.connect();
    const error = await failed;
    assert.equal(error.data?.code, code);
    assert.equal(socket.connected, false);
    socket.disconnect();
  }
  async function create(session = a, key = randomUUID(), extra = {}) {
    const response = await fetchApi(base + '/orders', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ symbol, side: 'BUY', size: 1, openPrice: 100, ...extra }),
    });
    return { status: response.status, body: await response.json() };
  }
  async function close(id, key = randomUUID()) {
    const response = await fetchApi(`${base}/orders/${id}/close`, {
      method: 'POST',
      headers: { ...a.headers, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ closePrice: 101 }),
    });
    return { status: response.status, body: await response.json() };
  }

  it('rejects missing/anonymous/expired sessions, forbidden or absent Origin, invalid CSRF and mismatching owner in middleware', async () => {
    await rejected(null, 'UNAUTHENTICATED');
    await rejected({ ...a, headers: { ...a.headers, cookie: a.anonymous } }, 'UNAUTHENTICATED');
    await rejected(a, 'ORIGIN_FORBIDDEN', {
      extraHeaders: { cookie: a.headers.cookie, origin: 'https://evil.example' },
    });
    await rejected(a, 'ORIGIN_FORBIDDEN', { extraHeaders: { cookie: a.headers.cookie } });
    await rejected(a, 'CSRF_INVALID', {
      auth: { csrfToken: 'invalid', expectedOwnerId: a.user.id },
    });
    await rejected(a, 'CSRF_INVALID', { auth: { expectedOwnerId: a.user.id } });
    await rejected(a, 'AUTH_CONTEXT_CHANGED', {
      auth: {
        csrfToken: a.headers['x-csrf-token'],
        expectedOwnerId: b.user.id,
        room: `user:${b.user.id}`,
      },
    });
    const expired = await login();
    await db.session.update({
      where: { digest: digest(expired) },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    await rejected(expired, 'UNAUTHENTICATED');
  });

  it('delivers create and close invalidations to both owner sessions, excludes B and ignores client room requests', async () => {
    const secondSession = await login();
    const [first, second, other] = await Promise.all([
      connected(a),
      connected(secondSession),
      connected(b),
    ]);
    const events = [[], [], []];
    [first, second, other].forEach((socket, index) =>
      socket.on('orders.changed', (event) => events[index].push(event)),
    );
    other.emit('join', `user:${a.user.id}`);
    other.emit('subscribe', { room: `user:${a.user.id}` });
    const firstEvent = once(first, 'orders.changed');
    const secondEvent = once(second, 'orders.changed');
    const saved = await create();
    assert.equal(saved.status, 201);
    const event = await firstEvent;
    assert.deepEqual(await secondEvent, event);
    assert.deepEqual(Object.keys(event).sort(), ['eventId', 'occurredAt', 'schemaVersion']);
    assert.equal(event.schemaVersion, 1);
    assert.match(event.eventId, /^[0-9a-f-]{36}$/);
    assert.equal(new Date(event.occurredAt).toISOString(), event.occurredAt);
    assert(
      await db.order.findUnique({ where: { id: BigInt(saved.body.data.id) } }),
      'delivery follows commit',
    );
    const closing = once(second, 'orders.changed');
    assert.equal((await close(saved.body.data.id)).status, 201);
    assert.notEqual((await closing).eventId, event.eventId);
    await delay(80);
    assert.equal(events[0].length, 2);
    assert.equal(events[1].length, 2);
    assert.equal(events[2].length, 0);
    for (const socket of [first, second, other]) socket.disconnect();
  });

  it('publishes once for concurrent idempotent creation and closure replays', async () => {
    const socket = await connected(a);
    const events = [];
    socket.on('orders.changed', (event) => events.push(event));
    const key = randomUUID();
    const saved = await Promise.all(Array.from({ length: 4 }, () => create(a, key)));
    for (const response of saved) assert.deepEqual(response, saved[0]);
    await delay(100);
    assert.equal(events.length, 1);
    const closeKey = randomUUID();
    const closed = await Promise.all(
      Array.from({ length: 4 }, () => close(saved[0].body.data.id, closeKey)),
    );
    for (const response of closed) assert.deepEqual(response, closed[0]);
    await delay(100);
    assert.equal(events.length, 2);
    assert.equal((await create(a, key)).status, 201);
    assert.equal((await close(saved[0].body.data.id, closeKey)).status, 201);
    await delay(80);
    assert.equal(events.length, 2);
    socket.disconnect();
  });

  it('publishes nothing when creation or closure rolls back after writing its business row', async () => {
    const socket = await connected(a);
    const events = [];
    socket.on('orders.changed', (event) => events.push(event));
    const key = randomUUID();
    const name = 'ws_rollback_' + randomUUID().replaceAll('-', '');
    await db.$executeRawUnsafe(
      `CREATE FUNCTION public."${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced rollback'; END; $$`,
    );
    try {
      await db.$executeRawUnsafe(
        `CREATE TRIGGER "${name}" BEFORE UPDATE ON public.order_creations FOR EACH ROW WHEN (NEW.key = '${key}'::uuid) EXECUTE FUNCTION public."${name}"()`,
      );
      try {
        assert.equal((await create(a, key)).status, 500);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER "${name}" ON public.order_creations`);
      }
      assert.equal(await db.orderCreation.count({ where: { key } }), 0);
      await delay(80);
      assert.equal(events.length, 0);
      const saved = await create();
      await delay(80);
      events.length = 0;
      const closeKey = randomUUID();
      await db.$executeRawUnsafe(
        `CREATE TRIGGER "${name}" BEFORE UPDATE ON public.order_closure_operations FOR EACH ROW WHEN (NEW.key = '${closeKey}'::uuid) EXECUTE FUNCTION public."${name}"()`,
      );
      try {
        assert.equal((await close(saved.body.data.id, closeKey)).status, 500);
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER "${name}" ON public.order_closure_operations`);
      }
      assert.equal(
        await db.orderClosure.count({ where: { orderId: BigInt(saved.body.data.id) } }),
        0,
      );
      await delay(80);
      assert.equal(events.length, 0);
    } finally {
      await db.$executeRawUnsafe(`DROP FUNCTION public."${name}"()`);
      socket.disconnect();
    }
  });

  it('disconnects immediately after logout and rejects the revoked cookie', async () => {
    const session = await login();
    const socket = await connected(session);
    const ended = once(socket, 'orders.session-ended');
    const disconnected = once(socket, 'disconnect');
    assert.equal(
      (await fetchApi(base + '/auth/logout', { method: 'POST', headers: session.headers })).status,
      204,
    );
    assert.deepEqual(await ended, { code: 'UNAUTHENTICATED' });
    await disconnected;
    await rejected(session, 'UNAUTHENTICATED');
  });

  it('rejects admission when logout commits while a previously valid DB result is held', async () => {
    const session = await login();
    const service = app.get(SessionService);
    const original = service.isCurrent;
    let release, reached;
    const held = new Promise((resolve) => {
      reached = resolve;
    });
    const resume = new Promise((resolve) => {
      release = resolve;
    });
    service.isCurrent = async function (candidate) {
      const current = await original.call(this, candidate);
      if (candidate.digest === digest(session)) {
        reached();
        await resume;
      }
      return current;
    };
    const socket = client(session);
    const failed = once(socket, 'connect_error');
    socket.connect();
    try {
      await held;
      assert.equal(
        (await fetchApi(base + '/auth/logout', { method: 'POST', headers: session.headers }))
          .status,
        204,
      );
      release();
      assert.equal((await failed).data?.code, 'UNAUTHENTICATED');
      assert.equal(socket.connected, false);
    } finally {
      release();
      service.isCurrent = original;
      socket.disconnect();
    }
  });

  it('disconnects at the fixed session expiry without requiring another event', async () => {
    const session = await login();
    await db.session.update({
      where: { digest: digest(session) },
      data: { expiresAt: new Date(Date.now() + 600) },
    });
    const socket = await connected(session);
    const ended = once(socket, 'orders.session-ended');
    assert.deepEqual(await ended, { code: 'UNAUTHENTICATED' });
    await rejected(session, 'UNAUTHENTICATED');
  });

  it('checks DB revocation before private emission and periodically without incoming events', async () => {
    const session = await login();
    const socket = await connected(session);
    const events = [];
    socket.on('orders.changed', (event) => events.push(event));
    const ended = once(socket, 'orders.session-ended');
    await db.session.delete({ where: { digest: digest(session) } });
    assert.equal((await create()).status, 201);
    await ended;
    assert.equal(events.length, 0);
    const periodic = await login();
    const periodicSocket = await connected(periodic);
    const periodicEnded = once(periodicSocket, 'orders.session-ended');
    await db.session.delete({ where: { digest: digest(periodic) } });
    await periodicEnded;
  });

  it('closes old sockets when login rotates A to B and rejects the previous cookie', async () => {
    const session = await login();
    const socket = await connected(session);
    const disconnected = once(socket, 'disconnect');
    const response = await fetchApi(base + '/auth/login', {
      method: 'POST',
      headers: { ...session.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'demo-b', password: process.env.DEMO_B_PASSWORD }),
    });
    assert.equal(response.status, 200);
    await disconnected;
    await rejected(session, 'UNAUTHENTICATED');
    const cookie = response.headers.getSetCookie()[0].split(';')[0];
    const csrf = await fetchApi(base + '/auth/csrf', { headers: { cookie } });
    const token = (await csrf.json()).token;
    await fetchApi(base + '/auth/logout', {
      method: 'POST',
      headers: { cookie, origin, 'x-csrf-token': token },
    });
  });

  it('disconnects clients exceeding the configured message byte limit', async () => {
    const socket = await connected(a);
    const disconnected = once(socket, 'disconnect');
    socket.emit(
      'unexpected-client-message',
      'x'.repeat(Number(process.env.ORDERS_WS_MAX_MESSAGE_BYTES ?? 4096) + 100),
    );
    await disconnected;
    assert.equal(socket.connected, false);
  });

  it('keeps committed HTTP writes successful if publishing throws synchronously or rejects asynchronously', async () => {
    const changes = app.get(OrdersChangesService);
    const original = changes.publish;
    changes.publish = () => {
      throw new Error('publication unavailable');
    };
    try {
      const result = await create();
      assert.equal(result.status, 201);
      assert(await db.order.findUnique({ where: { id: BigInt(result.body.data.id) } }));
    } finally {
      changes.publish = original;
    }
    const detach = changes.attach(async () => {
      throw new Error('transport unavailable');
    });
    try {
      const result = await create();
      assert.equal(result.status, 201);
      assert(await db.order.findUnique({ where: { id: BigInt(result.body.data.id) } }));
      assert.equal((await close(result.body.data.id)).status, 201);
      await delay(30);
    } finally {
      detach();
    }
  });
});

describe('Gateway admission budgets and trusted client addresses', () => {
  let app, base, session;
  const sockets = new Set();
  const previous = {};
  const settings = {
    DATABASE_URL: '',
    ORDERS_WS_MAX_ATTEMPTS: '2',
    ORDERS_WS_ATTEMPT_WINDOW_SECONDS: '1',
    ORDERS_WS_MAX_CONNECTIONS_PER_SESSION: '1',
    TRUSTED_PROXIES: '',
  };

  async function start() {
    app = await createApi({ logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  }

  before(async () => {
    settings.DATABASE_URL = assertLocalTestDatabase(
      process.env.TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL,
    ).href;
    for (const [key, value] of Object.entries(settings)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    await start();
    session = await signIn(base);
  });

  after(async () => {
    for (const socket of sockets) socket.disconnect();
    if (session)
      await fetchApi(base + '/auth/logout', { method: 'POST', headers: session.headers });
    await app?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function attempt(address) {
    const socket = io(base + '/orders', {
      path: '/api/orders-socket',
      transports: ['websocket'],
      autoConnect: false,
      reconnection: false,
      auth: { csrfToken: session.headers['x-csrf-token'], expectedOwnerId: session.user.id },
      extraHeaders: { origin, cookie: session.headers.cookie, 'x-forwarded-for': address },
    });
    sockets.add(socket);
    const result = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Admission timed out')), 4000);
      socket.once('connect', () => {
        clearTimeout(timeout);
        resolve({ socket });
      });
      socket.once('connect_error', (error) => {
        clearTimeout(timeout);
        resolve({ socket, code: error.data?.code, transportRejected: !error.data?.code });
      });
    });
    socket.connect();
    return result;
  }

  it('enforces the session quota for concurrent admissions and ignores forwarding from untrusted peers', async () => {
    const results = await Promise.all([attempt('203.0.113.1'), attempt('203.0.113.2')]);
    assert.equal(results.filter((result) => result.socket.connected).length, 1);
    assert.equal(results.filter((result) => result.code === 'RATE_LIMITED').length, 1);
    assert.equal((await attempt('203.0.113.3')).transportRejected, true);
    for (const result of results) result.socket.disconnect();
  });

  it('accepts a fresh attempt after the configured admission window', async () => {
    await delay(1100);
    const result = await attempt('203.0.113.4');
    assert.equal(result.code, undefined);
    assert.equal(result.socket.connected, true);
    result.socket.disconnect();
  });

  it('counts raw upgrades even when a client never sends a Socket.IO CONNECT packet', async () => {
    await delay(1100);
    const raw = [];
    try {
      for (let index = 0; index < 2; index++) {
        const socket = new globalThis.WebSocket(
          base.replace('http:', 'ws:') + '/api/orders-socket/?EIO=4&transport=websocket',
        );
        raw.push(socket);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Raw upgrade timed out')), 4000);
          socket.addEventListener(
            'open',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
          socket.addEventListener(
            'error',
            () => {
              clearTimeout(timer);
              reject(new Error('Raw upgrade rejected'));
            },
            { once: true },
          );
        });
      }
      assert.equal((await attempt('203.0.113.5')).transportRejected, true);
    } finally {
      for (const socket of raw) socket.close();
    }
  });

  it('separates clients only behind a trusted proxy while retaining the per-client budget', async () => {
    await app.close();
    process.env.TRUSTED_PROXIES = 'loopback';
    process.env.ORDERS_WS_MAX_ATTEMPTS = '1';
    process.env.ORDERS_WS_MAX_CONNECTIONS_PER_SESSION = '20';
    await start();
    const first = await attempt('203.0.113.10');
    assert.equal(first.socket.connected, true);
    assert.equal((await attempt('203.0.113.10')).transportRejected, true);
    const second = await attempt('203.0.113.11');
    assert.equal(second.socket.connected, true);
    first.socket.disconnect();
    second.socket.disconnect();
  });
});
