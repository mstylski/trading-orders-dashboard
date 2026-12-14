import 'reflect-metadata';
import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { before, after, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createApi } from '../../dist/api/src/create-api.js';
import { SESSION_COOKIE_NAME } from '../../dist/api/contracts/session-cookie.js';
import { createPrismaClient } from '../../dist/api/prisma/client.js';
import { assertLocalTestDatabase } from './support/database-safety.mjs';
import { fetchApi, origin, signIn } from './support/auth.mjs';

describe('Account and session boundaries', () => {
  let app, base, db, a, b;
  const input = { symbol: 'BTCUSD', side: 'BUY', size: 1.25, openPrice: 100 };
  const call = (path, headers = {}, body) =>
    fetchApi(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  async function start() {
    app = await createApi({ logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  }

  before(async () => {
    process.env.DATABASE_URL = assertLocalTestDatabase(
      process.env.TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL,
    ).href;
    process.env.LOGIN_MAX_ATTEMPTS = '2';
    process.env.LOGIN_MAX_ATTEMPTS_PER_IP = '10';
    db = createPrismaClient(assertLocalTestDatabase(process.env['TEST_DATABASE_URL']).href);
    await start();
    a = await signIn(base);
    b = await signIn(base, 'b');
  });
  after(async () => {
    for (const session of [a, b]) if (session) await call('/auth/logout', session.headers, {});
    await app?.close();
    await db?.$disconnect();
  });

  it('guards all order routes before validation, exposes only public identity and rotates the anonymous cookie', async () => {
    const key = randomUUID();
    for (const [path, body] of [
      ['/auth/me'],
      ['/orders'],
      ['/orders?status=closed'],
      ['/orders', input],
      ['/orders/1/close', {}],
      ['/orders/operations/' + key],
      ['/orders/1/close/operations/' + key],
      ['/auth/logout', {}],
    ]) {
      const res = await call(path, {}, body);
      assert.equal(res.status, 401);
      assert.match(res.headers.get('cache-control'), /private, no-store/);
      assert(!res.headers.has('set-cookie'));
    }
    for (const path of ['/instruments', '/contract-types'])
      assert.equal((await call(path)).status, 200);
    assert.equal((await call('/auth/me', { cookie: a.anonymous })).status, 401);
    assert(
      isDeepStrictEqual(a.user, { id: a.user.id, login: 'demo-a' }),
      'Login returns a public user DTO',
    );
    const me = await call('/auth/me', a.headers);
    assert(isDeepStrictEqual(await me.json(), a.user), '/auth/me returns the same public user DTO');
    assert(!me.headers.has('set-cookie'));
    assert.equal(Number(me.headers.get('X-Session-Expires-At')), a.expiresAt);
  });

  it('rotates the browser session on account change and rejects stale logout owners', async () => {
    const first = await signIn(base);
    let current = first.headers;
    try {
      assert(first.headers.cookie.startsWith(`${SESSION_COOKIE_NAME}=`));
      assert.equal(
        (await call('/auth/me', { cookie: first.headers.cookie.replace('=', '.legacy=') })).status,
        401,
      );
      const login = await call('/auth/login', first.headers, {
        login: 'demo-b',
        password: process.env.DEMO_B_PASSWORD,
      });
      assert.equal(login.status, 200);
      assert(
        isDeepStrictEqual(await login.json(), b.user),
        'Login returns the new public user DTO',
      );
      assert.equal(login.headers.getSetCookie().length, 1);
      const cookie = login.headers.getSetCookie()[0].split(';')[0];
      assert(cookie.startsWith(`${SESSION_COOKIE_NAME}=`));
      assert(cookie !== first.headers.cookie, 'Login rotates the session cookie');
      const csrf = await call('/auth/csrf', { cookie });
      current = { origin, cookie, 'x-csrf-token': (await csrf.json()).token };
      assert.equal((await call('/auth/me', first.headers)).status, 401);
      const me = await call('/auth/me', current);
      assert.equal(me.status, 200);
      assert(
        isDeepStrictEqual(await me.json(), b.user),
        '/auth/me returns the new public user DTO',
      );
      const mismatchedLogout = await call(
        '/auth/logout',
        { ...current, 'x-expected-session-owner': String(a.user.id) },
        {},
      );
      assert.equal(mismatchedLogout.status, 401);
      assert(!mismatchedLogout.headers.has('set-cookie'));
      assert.equal((await call('/auth/me', current)).status, 200);
      assert.equal(
        (
          await call(
            '/auth/logout',
            { ...current, 'x-expected-session-owner': String(b.user.id) },
            {},
          )
        ).status,
        204,
      );
      assert.equal((await call('/auth/me', current)).status, 401);
      assert.equal((await call('/auth/me', a.headers)).status, 200);
      assert.equal((await call('/auth/me', b.headers)).status, 200);
    } finally {
      await call('/auth/logout', current, {});
    }
  });

  it('rejects order requests when their expected owner differs from the session owner', async () => {
    const key = randomUUID();
    const headers = {
      ...b.headers,
      'idempotency-key': key,
      'x-expected-order-owner': String(a.user.id),
    };
    try {
      for (const [path, body] of [
        ['/orders'],
        ['/orders?status=closed'],
        ['/orders/operations/' + key],
        ['/orders/1/close/operations/' + key],
        ['/orders', input],
        ['/orders/1/close', { closePrice: 120 }],
      ]) {
        const response = await call(path, headers, body);
        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), {
          message: 'Unauthorized',
          statusCode: 401,
        });
      }
      assert.equal(await db.orderCreation.count({ where: { key } }), 0);
      const matching = { ...headers, 'x-expected-order-owner': String(b.user.id) };
      const res = await call('/orders', matching);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { data: [] });
      assert.equal(
        (await call('/orders', { ...matching, 'x-expected-order-owner': `0${b.user.id}` })).status,
        401,
      );
      assert.equal((await call('/auth/me', headers)).status, 200);
    } finally {
      await db.order.deleteMany({ where: { creation: { is: { key } } } });
    }
  });

  it('isolates histories, scoped keys, reads and writes, even with known identifiers', async () => {
    const key = randomUUID(),
      closeKey = randomUUID();
    const headers = (s, k) => ({ ...s.headers, 'idempotency-key': k });
    async function create(s) {
      const res = await call('/orders', headers(s, key), input);
      assert.equal(res.status, 201);
      return (await res.json()).data;
    }
    try {
      const first = await create(a);
      assert.deepEqual(await (await call('/orders', b.headers)).json(), { data: [] });
      assert.equal((await call('/orders/operations/' + key, b.headers)).status, 404);
      assert.equal(
        (await call('/orders/' + first.id + '/close', headers(b, closeKey), { closePrice: 120 }))
          .status,
        404,
      );
      assert.equal(await db.orderClosure.count({ where: { orderId: BigInt(first.id) } }), 0);
      assert.equal(await db.orderClosureOperation.count({ where: { key: closeKey } }), 0);
      const second = await create(b);
      assert.notEqual(first.id, second.id);
      assert.deepEqual(await create(a), first);
      assert.deepEqual(await create(b), second);
      assert.deepEqual(await (await call('/orders/operations/' + key, b.headers)).json(), {
        data: second,
      });
      const close = (s, id) =>
        call('/orders/' + id + '/close', headers(s, closeKey), { closePrice: 120 });
      assert.equal((await close(a, first.id)).status, 201);
      assert.equal(
        (await call('/orders/' + first.id + '/close/operations/' + closeKey, b.headers)).status,
        404,
      );
      assert.deepEqual(await (await call('/orders?status=closed', b.headers)).json(), { data: [] });
      assert.equal((await close(b, second.id)).status, 201);
      assert.equal((await close(b, first.id)).status, 404);
      const own = await (await call('/orders?status=closed', b.headers)).json();
      assert.deepEqual(
        own.data.map((o) => o.id),
        [second.id],
      );
      assert.deepEqual(await (await close(b, second.id)).json(), { data: own.data[0] });
      assert.equal((await call('/orders', headers(a, key), { ...input, size: 99 })).status, 409);
      assert.equal(
        (await call('/orders', headers(b, randomUUID()), { ...input, userId: a.user.id })).status,
        400,
      );
    } finally {
      await db.order.deleteMany({ where: { creation: { is: { key } } } });
    }
  });

  it('rejects wrong CSRF and origins on writes without reserving a key or destroying the session', async () => {
    const key = randomUUID();
    const first = await db.order.findFirstOrThrow({ where: { userId: a.user.id } });
    for (const overrides of [
      { 'x-csrf-token': '' },
      { 'x-csrf-token': b.headers['x-csrf-token'] },
      { origin: 'https://untrusted.example' },
      { origin: '' },
    ]) {
      const headers = { ...a.headers, ...overrides, 'idempotency-key': key };
      for (const [path, body] of [
        ['/orders', input],
        [`/orders/${first.id}/close`, { closePrice: 123 }],
        ['/auth/logout', {}],
      ]) {
        assert.equal((await call(path, headers, body)).status, 403);
      }
    }
    assert.equal(await db.orderCreation.count({ where: { key } }), 0);
    assert.equal(await db.orderClosureOperation.count({ where: { key } }), 0);
    assert.equal((await call('/auth/me', a.headers)).status, 200);
  });

  it('enforces fixed expiry in PostgreSQL and invalidates logged-out sessions across an API restart', async () => {
    const session = await signIn(base, 'b');
    const token = session.headers.cookie.split('=')[1];
    const digest = createHmac('sha256', process.env.SESSION_SECRET).update(token).digest('hex');
    const record = await db.session.findUniqueOrThrow({ where: { digest } });
    assert.equal(record.expiresAt.getTime(), session.expiresAt);
    await app.close();
    await start();
    assert.equal((await call('/auth/me', session.headers)).status, 200);
    const csrf = await call('/auth/csrf', session.headers);
    assert(
      isDeepStrictEqual(await csrf.json(), {
        token: session.headers['x-csrf-token'],
        userId: session.user.id,
      }),
      'The CSRF token and owner survive restart',
    );
    assert.equal(
      (await call('/auth/logout', { ...session.headers, 'x-csrf-token': randomUUID() }, {})).status,
      403,
    );
    await db.session.update({
      where: { digest },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    assert.equal((await call('/orders', session.headers)).status, 401);
    await db.session.delete({ where: { digest } });
    const logout = await call('/auth/logout', b.headers, {});
    assert.equal(logout.status, 204);
    assert(
      logout.headers
        .getSetCookie()
        .some((h) => h.startsWith(`${SESSION_COOKIE_NAME}=;`) && h.includes('Expires=')),
    );
    await app.close();
    await start();
    assert.equal((await call('/orders', b.headers)).status, 401);
  });

  it('expires a short session at the original deadline after intervening reads', async () => {
    await app.close();
    const ttl = process.env.SESSION_TTL_SECONDS;
    process.env.SESSION_TTL_SECONDS = '3';
    try {
      await start();
      const session = await signIn(base);
      await delay(1050);
      const me = await call('/auth/me', session.headers);
      assert.equal(me.status, 200);
      assert(!me.headers.has('set-cookie'));
      assert.equal(Number(me.headers.get('X-Session-Expires-At')), session.expiresAt);
      await delay(Math.max(0, session.expiresAt - Date.now() + 30));
      assert.equal((await call('/orders', session.headers)).status, 401);
    } finally {
      if (ttl === undefined) delete process.env.SESSION_TTL_SECONDS;
      else process.env.SESSION_TTL_SECONDS = ttl;
      await app.close();
      await start();
    }
  });

  it('sets Secure on session creation, rotation and removal for an HTTPS frontend', async () => {
    const previousOrigins = process.env.APP_ORIGINS;
    const httpsOrigin = 'https://dashboard.example';
    await app.close();
    process.env.APP_ORIGINS = httpsOrigin;
    try {
      await start();
      const csrf = await call('/auth/csrf');
      const anon = csrf.headers.getSetCookie()[0];
      assert(anon.includes('Secure'));
      const login = await call(
        '/auth/login',
        {
          cookie: anon.split(';')[0],
          origin: httpsOrigin,
          'x-csrf-token': (await csrf.json()).token,
        },
        { login: 'demo-b', password: process.env.DEMO_B_PASSWORD },
      );
      assert.equal(login.status, 200);
      const issued = login.headers.getSetCookie()[0];
      assert(issued.includes('Secure'));
      const cookie = issued.split(';')[0];
      const next = await call('/auth/csrf', { cookie });
      const out = await call(
        '/auth/logout',
        { origin: httpsOrigin, cookie, 'x-csrf-token': (await next.json()).token },
        {},
      );
      assert.equal(out.status, 204);
      assert(out.headers.getSetCookie()[0].includes('Secure'));
    } finally {
      if (previousOrigins === undefined) delete process.env.APP_ORIGINS;
      else process.env.APP_ORIGINS = previousOrigins;
      await app.close();
      await start();
    }
  });

  it('requires login CSRF, gives identical credential errors and limits failed attempts per client and login', async () => {
    const csrf = await call('/auth/csrf');
    const set = csrf.headers.getSetCookie()[0];
    assert(
      set.includes('HttpOnly') &&
        set.includes('SameSite=Lax') &&
        set.includes('Path=/') &&
        !set.includes('Secure'),
    );
    const cookie = set.split(';')[0];
    const headers = { origin, cookie, 'x-csrf-token': (await csrf.json()).token };
    let sessionCookie = cookie;
    try {
      for (const login of ['demo-a', 'missing', 'demo-a']) {
        const res = await call('/auth/login', headers, { login, password: randomUUID() });
        assert.equal(res.status, 401);
        assert.deepEqual(await res.json(), {
          message: 'Invalid login or password',
          error: 'Unauthorized',
          statusCode: 401,
        });
      }
      assert.equal(
        (await call('/auth/login', headers, { login: 'demo-a', password: 'incorrect' })).status,
        429,
      );

      const otherLogin = await call('/auth/login', headers, {
        login: 'demo-b',
        password: process.env.DEMO_B_PASSWORD,
      });
      assert.equal(otherLogin.status, 200);
      sessionCookie = otherLogin.headers.getSetCookie()[0].split(';')[0];
      assert(
        isDeepStrictEqual(await otherLogin.json(), b.user),
        'Login returns the public user DTO',
      );

      await app.close();
      await start();
      const withoutCsrf = await call(
        '/auth/login',
        { origin, cookie: sessionCookie },
        { login: 'demo-a', password: 'incorrect' },
      );
      assert.equal(withoutCsrf.status, 403);
    } finally {
      await db.session.deleteMany({
        where: {
          digest: createHmac('sha256', process.env.SESSION_SECRET)
            .update(sessionCookie.split('=')[1])
            .digest('hex'),
        },
      });
    }
  });

  it('caps attempts across distinct logins and only separates clients behind a trusted proxy', async () => {
    await app.close();
    process.env.LOGIN_MAX_ATTEMPTS_PER_IP = '3';
    process.env.TRUSTED_PROXIES = '127.0.0.1';
    await start();
    const csrf = await call('/auth/csrf');
    const cookie = csrf.headers.getSetCookie()[0].split(';')[0];
    const headers = { origin, cookie, 'x-csrf-token': (await csrf.json()).token };
    const attempt = (client, number) =>
      call(
        '/auth/login',
        { ...headers, 'x-forwarded-for': client },
        { login: `unknown-user-${number}`, password: randomUUID() },
      );
    try {
      for (const number of [1, 2, 3]) {
        assert.equal((await attempt('192.0.2.10', number)).status, 401);
      }
      const limited = await attempt('192.0.2.10', 4);
      assert.equal(limited.status, 429);
      assert.deepEqual(await limited.json(), {
        statusCode: 429,
        message: 'Too many login attempts',
        error: 'Too Many Requests',
      });
      assert.match(limited.headers.get('cache-control'), /private, no-store/);
      assert.equal((await attempt('192.0.2.11', 4)).status, 401);

      await app.close();
      process.env.TRUSTED_PROXIES = '';
      await start();
      for (const number of [1, 2, 3]) {
        assert.equal((await attempt(`192.0.2.${number}`, number)).status, 401);
      }
      assert.equal((await attempt('192.0.2.4', 4)).status, 429);
    } finally {
      await db.session.deleteMany({
        where: {
          digest: createHmac('sha256', process.env.SESSION_SECRET)
            .update(cookie.split('=')[1])
            .digest('hex'),
        },
      });
    }
  });
});
