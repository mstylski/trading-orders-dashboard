import { signIn } from './support/auth.mjs';
import 'reflect-metadata';
import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { URL } from 'node:url';
import pg from 'pg';
import { ApiErrorCode } from '../../dist/api/contracts/api-error-code.js';
import { createPrismaClient } from '../../dist/api/prisma/client.js';
import { createApi } from '../../dist/api/src/create-api.js';
import { assertLocalTestDatabase } from './support/database-safety.mjs';

const originalOrders = JSON.parse(
  readFileSync(new URL('../data/order-data.json', import.meta.url), 'utf8'),
);
const scope = 'POST /orders/:id/close';

describe('Durable order closures (HTTP, real PostgreSQL, transaction conflicts)', () => {
  let app;
  let baseUrl;
  let prisma;
  let session;
  const originalDatabaseUrl = process.env['DATABASE_URL'];

  async function startApi() {
    app = await createApi({ logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  }

  before(async () => {
    const databaseUrl = assertLocalTestDatabase(
      process.env['TEST_RUNTIME_DATABASE_URL'] ?? process.env['TEST_DATABASE_URL'],
    );
    databaseUrl.searchParams.set('options', '-c timezone=Europe/Warsaw');
    process.env['DATABASE_URL'] = databaseUrl.href;
    prisma = createPrismaClient(assertLocalTestDatabase(process.env['TEST_DATABASE_URL']).href);
    await startApi();
    session = await signIn(baseUrl);
  });

  after(async () => {
    try {
      if (session)
        await globalThis.fetch(baseUrl + '/auth/logout', {
          method: 'POST',
          headers: session.headers,
        });
      await app?.close();
      await prisma?.$disconnect();
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env['DATABASE_URL'];
      else process.env['DATABASE_URL'] = originalDatabaseUrl;
    }
  });

  async function request(path, { body, rawBody, key, expectedStatus = 200 } = {}) {
    const response = await globalThis.fetch(`${baseUrl}${path}`, {
      headers: session.headers,
      ...(body !== undefined || rawBody !== undefined
        ? {
            method: 'POST',
            body: rawBody ?? JSON.stringify(body),
            headers: {
              ...session.headers,
              'content-type': 'application/json',
              ...(key === null ? {} : { 'idempotency-key': key ?? randomUUID() }),
            },
          }
        : {}),
      signal: globalThis.AbortSignal.timeout(5000),
    });
    const result = await response.json();
    assert.equal(response.status, expectedStatus, `${path}: ${JSON.stringify(result)}`);
    assert.match(response.headers.get('content-type'), /application\/json/);
    return result;
  }

  function close(id, closePrice = 68000.25, key = randomUUID(), expectedStatus = 201) {
    return request(`/orders/${id}/close`, { body: { closePrice }, key, expectedStatus });
  }

  async function withOrders(check, count = 1) {
    const symbol = `CLOSURE_${randomUUID()}`;
    let instrumentCreated = false;
    try {
      await prisma.instrument.create({ data: { symbol, contractType: 0 } });
      instrumentCreated = true;
      const created = [];
      for (let index = 0; index < count; index++) {
        const input = { symbol, side: index % 2 ? 'SELL' : 'BUY', size: 1.5, openPrice: 67250.25 };
        const key = randomUUID();
        const body = await request('/orders', { body: input, key, expectedStatus: 201 });
        created.push({ ...body.data, creationKey: key, creationInput: input });
      }
      await check(created);
    } finally {
      if (instrumentCreated) {
        // Cascading registry/closure rows are removed even after a lost response.
        await prisma.order.deleteMany({ where: { symbol } });
        await prisma.instrument.delete({ where: { symbol } });
      }
    }
    assert.deepEqual(await request('/orders'), originalOrders);
    assert.deepEqual(await request('/orders?status=closed'), { data: [] });
  }

  function orderFields({ creationKey, creationInput, ...order }) {
    assert(creationKey && creationInput);
    return order;
  }

  it('persists exactly one complete closure with backend time and reads status from its presence', async () => {
    await withOrders(async ([order]) => {
      const before = Date.now();
      const body = await close(order.id);
      const after = Date.now();
      assert.deepEqual(Object.keys(body), ['data']);
      assert.deepEqual(body.data, {
        ...orderFields(order),
        closePrice: 68000.25,
        closeTime: body.data.closeTime,
      });
      assert(Number.isSafeInteger(body.data.closeTime));
      assert(body.data.closeTime >= before && body.data.closeTime <= after);
      const stored = await prisma.orderClosure.findUniqueOrThrow({
        where: { orderId: BigInt(order.id) },
      });
      assert.equal(stored.closePrice.toString(), '68000.25');
      assert.equal(stored.closeTime.getTime(), body.data.closeTime);
      // A Prisma read can mask a timezone shift if Prisma also wrote the timestamp.
      const sql = new pg.Client({
        connectionString: assertLocalTestDatabase(
          process.env['TEST_RUNTIME_DATABASE_URL'] ?? process.env['TEST_DATABASE_URL'],
        ).href,
        options: '-c timezone=Europe/Warsaw',
        connectionTimeoutMillis: 1000,
      });
      try {
        await sql.connect();
        const { rows } = await sql.query(
          `SELECT current_setting('TimeZone') AS timezone,
                  (EXTRACT(EPOCH FROM o.open_time) * 1000)::bigint AS open_ms,
                  (EXTRACT(EPOCH FROM c.close_time) * 1000)::bigint AS close_ms
           FROM public.orders o
           JOIN public.order_closures c ON c.order_id = o.id
           WHERE o.id = $1`,
          [order.id],
        );
        assert.deepEqual(rows, [
          {
            timezone: 'Europe/Warsaw',
            open_ms: String(order.openTime),
            close_ms: String(body.data.closeTime),
          },
        ]);
      } finally {
        await sql.end();
      }
      const [precision] = await prisma.$queryRaw`
        SELECT close_time = date_trunc('milliseconds', close_time) AS milliseconds
        FROM public.order_closures WHERE order_id = ${BigInt(order.id)}
      `;
      assert.equal(precision.milliseconds, true);
      assert.deepEqual(await request('/orders?status=open'), originalOrders);
      assert.deepEqual(await request('/orders?status=closed'), { data: [body.data] });
      assert.deepEqual(await request('/orders?status=CLOSED'), { data: [body.data] });
      // Closing preserves all creation history on the original row.
      const history = await prisma.order.findUniqueOrThrow({ where: { id: BigInt(order.id) } });
      assert.equal(history.openPrice.toString(), order.openPrice.toString());
      assert.equal(history.openTime.getTime(), order.openTime);
      assert.equal(history.size.toString(), order.size.toString());
    });
  });

  it('replays before checking already-closed status, normalizing the id and UUID, and survives restart', async () => {
    await withOrders(async ([order]) => {
      const key = randomUUID();
      const first = await close(order.id, 68000.25, key);
      const saved = await prisma.orderClosureOperation.findUniqueOrThrow({
        where: { userId_scope_key: { userId: session.user.id, scope, key } },
      });
      assert.equal(saved.statusCode, 201);
      assert.deepEqual(saved.responseBody, first);
      assert.match(saved.requestHash, /^[0-9a-f]{64}$/);
      await setTimeout(20);
      assert.deepEqual(await close(`000${order.id}`, 68000.25, key.toUpperCase()), first);
      assert.deepEqual(await request(`/orders/${order.id}/close/operations/${key}`), first);

      // Historical operation responses stay unchanged even if current data changes.
      await prisma.order.update({ where: { id: BigInt(order.id) }, data: { swap: 10 } });
      await app.close();
      await startApi();
      assert.deepEqual(await close(order.id, 68000.25, key), first);
      assert.deepEqual(
        await request(`/orders/${order.id}/close/operations/${key.toUpperCase()}`),
        first,
      );
      assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 1);
      assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 1);
    });
  });

  it('rejects a reused close key for a different price or order, and hides a nonexistent order', async () => {
    await withOrders(async ([first, second]) => {
      const key = randomUUID();
      const original = await close(first.id, 68000.25, key);
      for (const [id, price] of [
        [first.id, 68001],
        [second.id, 68000.25],
      ]) {
        const conflict = await close(id, price, key, 409);
        assert.equal(conflict.code, ApiErrorCode.IdempotencyKeyReused);
      }
      assert.deepEqual(await close(first.id, 68000.25, key), original);
      await close(Number.MAX_SAFE_INTEGER, 68000.25, key, 404);
      await request(`/orders/${second.id}/close/operations/${key}`, { expectedStatus: 404 });
      assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(second.id) } }), 0);
    }, 2);
  });

  it('keeps creation and closure keys in separate scopes and creation replay cannot reopen an order', async () => {
    await withOrders(async ([order]) => {
      const closed = await close(order.id, 68000.25, order.creationKey);
      const replay = await request('/orders', {
        body: order.creationInput,
        key: order.creationKey,
        expectedStatus: 201,
      });
      assert.deepEqual(replay, { data: orderFields(order) });
      assert.deepEqual(await request('/orders?status=open'), originalOrders);
      assert.deepEqual(await request('/orders?status=closed'), { data: [closed.data] });
      assert.equal(await prisma.orderCreation.count({ where: { key: order.creationKey } }), 1);
      assert.equal(
        await prisma.orderClosureOperation.count({ where: { key: order.creationKey } }),
        1,
      );
    });
  });

  it('returns ORDER_ALREADY_CLOSED for another key without committing its reservation', async () => {
    await withOrders(async ([order]) => {
      const first = await close(order.id);
      const key = randomUUID();
      const conflict = await close(order.id, 1, key, 409);
      assert.equal(conflict.code, ApiErrorCode.OrderAlreadyClosed);
      assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 0);
      assert.deepEqual(await request('/orders?status=closed'), { data: [first.data] });
    });
  });

  it('returns 404 for a missing order and leaves operation lookup unresolved without reserving', async () => {
    const key = randomUUID();
    const id = Number.MAX_SAFE_INTEGER;
    assert.equal((await close(id, 68000.25, key, 404)).statusCode, 404);
    assert.equal(
      (await request(`/orders/${id}/close/operations/${key}`, { expectedStatus: 404 })).statusCode,
      404,
    );
    assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 0);
  });

  it('does not create a registry entry when querying a missing result for an existing open order', async () => {
    await withOrders(async ([order]) => {
      const key = randomUUID();
      await request(`/orders/${order.id}/close/operations/${key}`, { expectedStatus: 404 });
      assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 0);
      assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 0);
      // A missing lookup leaves the same key reusable for the intended write.
      await close(order.id, 68000.25, key);
    });
  });

  for (const id of ['0', '-1', '1.5', '1e3', 'NaN', 'abc', '9007199254740992']) {
    it(`rejects invalid route id ${id} before reserving the key`, async () => {
      const key = randomUUID();
      assert.equal((await close(id, 68000.25, key, 400)).statusCode, 400);
      await request(`/orders/${id}/close/operations/${key}`, { expectedStatus: 400 });
      assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 0);
    });
  }

  for (const key of [null, '', 'not-a-uuid', '12345678-1234-1234-1234-123456789abc']) {
    it(`rejects missing or invalid close key (${key})`, async () => {
      await withOrders(async ([order]) => {
        assert.equal((await close(order.id, 68000.25, key, 400)).statusCode, 400);
        assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 0);
      });
    });
  }

  it('rejects an invalid operation lookup key', async () => {
    await request('/orders/1/close/operations/not-a-uuid', { expectedStatus: 400 });
  });

  const invalidPrices = [0, -1, '68000.25', null, true, {}, []];
  for (const price of invalidPrices) {
    it(`rejects closePrice=${JSON.stringify(price)} before persisting`, async () => {
      await withOrders(async ([order]) => {
        const key = randomUUID();
        const body = await close(order.id, price, key, 400);
        assert(Array.isArray(body.message));
        assert(body.message.some((message) => message.includes('closePrice')));
        assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 0);
        assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 0);
      });
    });
  }

  for (const rawBody of ['{}', '{"closePrice":1e400}', '{"closePrice":1e-400}']) {
    it(`rejects missing, infinite or underflowed prices (${rawBody})`, async () => {
      await withOrders(async ([order]) => {
        const key = randomUUID();
        await request(`/orders/${order.id}/close`, { rawBody, key, expectedStatus: 400 });
        assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 0);
      });
    });
  }

  for (const extra of [{ closeTime: 0 }, { size: 0.5 }, { status: 'closed' }]) {
    it(`rejects client-assigned close metadata ${JSON.stringify(extra)}`, async () => {
      await withOrders(async ([order]) => {
        const key = randomUUID();
        await request(`/orders/${order.id}/close`, {
          body: { closePrice: 68000.25, ...extra },
          key,
          expectedStatus: 400,
        });
        assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 0);
      });
    });
  }

  it('commits only one closure when concurrent requests use the same key', async () => {
    await withOrders(async ([order]) => {
      const key = randomUUID();
      const settled = await Promise.allSettled(
        Array.from({ length: 6 }, () => close(order.id, 68000.25, key)),
      );
      const results = settled.map((result) => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });
      for (const body of results) assert.deepEqual(body, results[0]);
      assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 1);
      assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 1);
    });
  });

  it('allows one winner and one ORDER_ALREADY_CLOSED for concurrent different keys', async () => {
    await withOrders(async ([order]) => {
      const keys = [randomUUID(), randomUUID()];
      const settled = await Promise.allSettled(
        keys.map(async (key, index) => {
          const response = await globalThis.fetch(`${baseUrl}/orders/${order.id}/close`, {
            method: 'POST',
            headers: {
              ...session.headers,
              'content-type': 'application/json',
              'idempotency-key': key,
            },
            body: JSON.stringify({ closePrice: 68000.25 + index }),
            signal: globalThis.AbortSignal.timeout(5000),
          });
          return { key, status: response.status, body: await response.json() };
        }),
      );
      const results = settled.map((result) => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });
      assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
      const winner = results.find(({ status }) => status === 201);
      const loser = results.find(({ status }) => status === 409);
      assert.equal(loser.body.code, ApiErrorCode.OrderAlreadyClosed);
      assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 1);
      assert.equal(await prisma.orderClosureOperation.count({ where: { key: { in: keys } } }), 1);
      assert.equal(await prisma.orderClosureOperation.count({ where: { key: loser.key } }), 0);
      assert.deepEqual(await request('/orders?status=closed'), { data: [winner.body.data] });
      assert.deepEqual(
        await request(`/orders/${order.id}/close/operations/${winner.key}`),
        winner.body,
      );
    });
  });

  it('enforces the foreign key and one-closure rule even for writes outside HTTP', async () => {
    await assert.rejects(
      prisma.orderClosure.create({
        data: {
          userId: session.user.id,
          orderId: BigInt(Number.MAX_SAFE_INTEGER),
          closePrice: 1,
          closeTime: new Date(),
        },
      }),
      (error) => error.code === 'P2003',
    );
    await withOrders(async ([order]) => {
      await close(order.id);
      await assert.rejects(
        prisma.orderClosure.create({
          data: {
            userId: session.user.id,
            orderId: BigInt(order.id),
            closePrice: 1,
            closeTime: new Date(),
          },
        }),
        (error) => error.code === 'P2002',
      );
      assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 1);
    });
  });

  for (const [price, reason] of [
    ['1e400', 'overflows to Infinity'],
    ['1e-400', 'underflows to zero'],
    ['9007199254740993', 'loses integer precision'],
    ['0.123456789012345678901', 'loses fractional precision'],
  ]) {
    it(`rejects a stored closePrice that ${reason} without affecting open reads or historical replay`, async () => {
      await withOrders(async ([order]) => {
        const key = randomUUID();
        const original = await close(order.id, 68000.25, key);
        await prisma.$executeRaw`
          UPDATE public.order_closures SET close_price = ${price}::numeric
          WHERE order_id = ${BigInt(order.id)}
        `;
        assert.deepEqual(await request('/orders?status=closed', { expectedStatus: 500 }), {
          statusCode: 500,
          message: 'Internal server error',
        });
        assert.deepEqual(await request('/orders?status=open'), originalOrders);
        assert.deepEqual(await close(order.id, 68000.25, key), original);
      });
    });
  }

  it('rejects stored submillisecond closeTime rather than silently truncating it', async () => {
    await withOrders(async ([order]) => {
      await close(order.id);
      await prisma.$executeRaw`
        UPDATE public.order_closures SET close_time = '2026-11-20T12:34:56.789123Z'::timestamptz
        WHERE order_id = ${BigInt(order.id)}
      `;
      assert.deepEqual(await request('/orders?status=closed', { expectedStatus: 500 }), {
        statusCode: 500,
        message: 'Internal server error',
      });
      assert.deepEqual(await request('/orders?status=open'), originalOrders);
    });
  });

  it('rolls back the reservation and closure if saving the response fails, then retries the same key', async () => {
    await withOrders(async ([order]) => {
      const key = randomUUID();
      const triggerName = `closure_failure_${randomUUID().replaceAll('-', '')}`;
      let functionCreated = false;
      let triggerCreated = false;
      try {
        // Raise after the closure INSERT, when completing its operation response.
        await prisma.$executeRawUnsafe(`
          CREATE FUNCTION public."${triggerName}"() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'forced closure response persistence failure'; END; $$
        `);
        functionCreated = true;
        await prisma.$executeRawUnsafe(`
          CREATE TRIGGER "${triggerName}" BEFORE UPDATE ON public.order_closure_operations
          FOR EACH ROW WHEN (NEW.key = '${key}'::uuid)
          EXECUTE FUNCTION public."${triggerName}"()
        `);
        triggerCreated = true;
        assert.deepEqual(await close(order.id, 68000.25, key, 500), {
          statusCode: 500,
          message: 'Internal server error',
        });
        assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 0);
        assert.equal(await prisma.orderClosureOperation.count({ where: { key } }), 0);
        const open = await request('/orders?status=open');
        assert(open.data.some(({ id }) => id === order.id));
        await request(`/orders/${order.id}/close/operations/${key}`, { expectedStatus: 404 });

        await prisma.$executeRawUnsafe(
          `DROP TRIGGER "${triggerName}" ON public.order_closure_operations`,
        );
        triggerCreated = false;
        const success = await close(order.id, 68000.25, key);
        assert.deepEqual(await close(order.id, 68000.25, key), success);
        assert.equal(await prisma.orderClosure.count({ where: { orderId: BigInt(order.id) } }), 1);
      } finally {
        if (triggerCreated) {
          await prisma.$executeRawUnsafe(
            `DROP TRIGGER "${triggerName}" ON public.order_closure_operations`,
          );
        }
        if (functionCreated) {
          await prisma.$executeRawUnsafe(`DROP FUNCTION public."${triggerName}"()`);
        }
      }
    });
  });
});
