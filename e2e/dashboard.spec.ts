import 'dotenv/config';
import { expect, Page, Response } from '@playwright/test';
import { appOrigin, login, logout, sessionCookie, test, writeHeaders } from './auth';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { verifySeedSnapshot } from '../api/prisma/verify';
import { testDatabaseUrl } from './test-database';

const databaseUrl = testDatabaseUrl();
const ordersUrl = 'http://localhost:4000/api/orders';
const openOrdersUrl = `${ordersUrl}?status=open`;
let pendingClosuresStorageKey: string;
let pendingOrderStorageKey: string;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Keep the established HTTP recovery scenarios deterministic when a POST response
// is deliberately withheld. The real handshake, reconnect and first subscription
// read remain active; orders-sync.spec.ts exercises delivery of change events.
test.beforeEach(async ({ context }) => {
  await context.routeWebSocket(/\/api\/orders-socket\/?\?/, (browser) => {
    const server = browser.connectToServer();
    server.onMessage((message) => {
      if (!message.toString().includes('"orders.changed"')) browser.send(message);
    });
  });
});

async function expectSubscribed(page: Page) {
  await expect(page.getByTestId('orders-connection-status')).toHaveAttribute(
    'data-status',
    'connected',
  );
  // Connected status precedes the coalesced first synchronization read.
  await expect
    .poll(async () =>
      page.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .some((entry) => entry.name.endsWith('/api/orders?status=open')),
      ),
    )
    .toBe(true);
}

interface SavedOrder {
  id: number;
  symbol: string;
  side: string;
  size: number;
  openPrice: number;
  openTime: number;
  swap: number;
}

interface SavedClosedOrder extends SavedOrder {
  closePrice: number;
  closeTime: number;
}

interface CapturedCreation {
  order: SavedOrder;
  status: number;
  input: unknown;
  key: string | undefined;
}

async function createOrderToClose(page: Page, keys: Set<string>): Promise<SavedOrder> {
  const before = Number(await page.getByTestId('orders-count').textContent());
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === ordersUrl) {
      const key = request.headers()['idempotency-key'];
      if (key) keys.add(key);
    }
  });
  const created = page.waitForResponse(
    (response) => response.url() === ordersUrl && response.request().method() === 'POST',
  );
  await page
    .getByTestId('order-form')
    .getByRole('button', { name: 'Dodaj zlecenie', exact: true })
    .click();
  const response = await created;
  expect(response.status()).toBe(201);
  const order = ((await response.json()) as { data: SavedOrder }).data;
  await expect(page.getByTestId('orders-count')).toHaveText(String(before + 1));
  await expect(page.getByTestId('order-form')).toHaveCount(0);
  return order;
}

async function expectNoClosedHistory(page: Page): Promise<void> {
  await expect(page.getByTestId('closed-orders-count')).toHaveCount(0);
  await expect(page.getByTestId('closed-order')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^Zamknięte zlecenia/ })).toHaveCount(0);
}

function observeOrderListRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.origin + url.pathname === ordersUrl) {
      urls.push(request.url());
    }
  });
  return urls;
}

test('closing persists after confirmation and reload with current counters and groups', async ({
  page,
  request,
}) => {
  const keys = new Set<string>();
  const orderListRequests = observeOrderListRequests(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let committed!: (order: SavedClosedOrder) => void;
  const saved = new Promise<SavedClosedOrder>((resolve) => (committed = resolve));
  try {
    await openFilledOrderForm(page);
    const order = await createOrderToClose(page, keys);
    const closeUrl = `${ordersUrl}/${order.id}/close`;
    await page.route(closeUrl, async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      expect(route.request().postDataJSON()).toEqual({ closePrice: 67250.25 });
      expect(route.request().headers()['idempotency-key']).toMatch(uuidPattern);
      committed(((await response.json()) as { data: SavedClosedOrder }).data);
      await gate;
      await route.fulfill({ response });
    });
    const started = Date.now();
    await page
      .getByRole('button', { name: `Zamknij zlecenie nr ${order.id}`, exact: true })
      .click();
    const closed = await saved;
    expect(closed).toMatchObject({ ...order, closePrice: 67250.25 });
    expect(Number.isSafeInteger(closed.closeTime)).toBe(true);
    expect(closed.closeTime).toBeGreaterThanOrEqual(started);
    expect(closed.closeTime).toBeLessThanOrEqual(Date.now());
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    await expectNoClosedHistory(page);
    const notification = page.locator('.notification').filter({
      has: page.getByText(`Zamknięto zlecenie nr ${order.id}`, { exact: true }),
    });
    await expect(notification).toHaveCount(0);
    release();
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expect(notification).toBeVisible();
    await expectNoClosedHistory(page);
    await notification.getByRole('button', { name: 'Zamknij powiadomienie', exact: true }).click();
    await expect(notification).toHaveCount(0);
    await expect(page.getByTestId('groups-count')).toHaveText('108 symboli');
    await expect(
      page.getByRole('button', { name: `Zamknij zlecenie nr ${order.id}`, exact: true }),
    ).toHaveCount(0);
    expect((await (await request.get(openOrdersUrl)).json()).data).not.toContainEqual(order);
    expect((await (await request.get(`${ordersUrl}?status=closed`)).json()).data).toEqual([closed]);
    const reloaded = await page.reload();
    await expectSubscribed(page);
    expect(reloaded?.status()).toBe(200);
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expectNoClosedHistory(page);
    await expect(page.locator('.notification')).toHaveCount(0);
    const ssr = await reloaded!.text();
    const ssrClosedHistory = await page.evaluate((html) => {
      const document = new DOMParser().parseFromString(html, 'text/html');
      return document.querySelector('[aria-labelledby="closed-title"]') !== null;
    }, ssr);
    expect(ssrClosedHistory).toBe(false);
    expect(orderListRequests).toEqual(Array(4).fill(openOrdersUrl));
  } finally {
    release?.();
    try {
      await page.unrouteAll({ behavior: 'wait' });
    } finally {
      await cleanupCreationKeys([...keys]);
    }
  }
});

test('a 409 followed by a failed refresh can be recovered with one open-orders GET', async ({
  page,
  request,
}) => {
  const keys = new Set<string>();
  const apiRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith('http://localhost:4000/api/')) {
      apiRequests.push(`${request.method()} ${request.url()}`);
    }
  });
  try {
    await openFilledOrderForm(page);
    const order = await createOrderToClose(page, keys);
    const closeUrl = `${ordersUrl}/${order.id}/close`;
    const earlierClose = await request.post(closeUrl, {
      headers: { 'Idempotency-Key': randomUUID() },
      data: { closePrice: 68000.25 },
    });
    expect(earlierClose.status()).toBe(201);

    await page.route(
      openOrdersUrl,
      (route) =>
        route.fulfill({
          status: 503,
          json: { message: 'Service unavailable' },
          headers: { 'Access-Control-Allow-Origin': '*' },
        }),
      { times: 1 },
    );
    const conflict = page.waitForResponse(closeUrl);
    const failedRefresh = page.waitForResponse(openOrdersUrl);
    const closeButton = page.getByRole('button', {
      name: `Zamknij zlecenie nr ${order.id}`,
      exact: true,
    });
    await closeButton.click();
    const closeResponse = await conflict;
    expect(closeResponse.status()).toBe(409);
    expect(await closeResponse.json()).toMatchObject({ code: 'ORDER_ALREADY_CLOSED' });
    expect((await failedRefresh).status()).toBe(503);
    const refresh = page.getByRole('button', { name: 'Odśwież listę zleceń', exact: true });
    await expect(refresh).toBeEnabled();
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    await expect(closeButton).toBeVisible();
    const requestsBeforeRetry = apiRequests.length;

    await refresh.click();
    await expect(refresh).toHaveCount(0);
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expect(closeButton).toHaveCount(0);
    await expect(page.getByText(`Zamknięto zlecenie nr ${order.id}`, { exact: true })).toHaveCount(
      0,
    );
    expect(apiRequests.slice(requestsBeforeRetry)).toEqual([`GET ${openOrdersUrl}`]);
    expect(apiRequests.filter((request) => request.startsWith(`GET ${ordersUrl}`))).toEqual(
      Array(4).fill(`GET ${openOrdersUrl}`),
    );
  } finally {
    try {
      await page.unrouteAll({ behavior: 'wait' });
    } finally {
      await cleanupCreationKeys([...keys]);
    }
  }
});

for (const recovery of ['retry', 'lookup'] as const) {
  test(`lost close response survives reload and ${recovery} with the original key and price`, async ({
    page,
    request,
  }) => {
    const keys = new Set<string>();
    const orderListRequests = observeOrderListRequests(page);
    const attempts: { key: string | undefined; input: unknown; order: SavedClosedOrder }[] = [];
    let currentBid = 67250.25;
    let committed!: () => void;
    const saved = new Promise<void>((resolve) => (committed = resolve));
    let releaseTimedOutResponse!: () => void;
    const timeoutGate = new Promise<void>((resolve) => (releaseTimedOutResponse = resolve));
    try {
      await openFilledOrderForm(page, () => currentBid);
      const order = await createOrderToClose(page, keys);
      const closeUrl = `${ordersUrl}/${order.id}/close`;
      await page.route(closeUrl, async (route) => {
        const response = await route.fetch();
        expect(response.status()).toBe(201);
        attempts.push({
          key: route.request().headers()['idempotency-key'],
          input: route.request().postDataJSON(),
          order: ((await response.json()) as { data: SavedClosedOrder }).data,
        });
        if (attempts.length === 1) {
          committed();
          // The retry case must reach Angular's request timeout before the route responds.
          if (recovery === 'retry') await timeoutGate;
          await route.abort('connectionreset');
        } else await route.fulfill({ response });
      });
      await page
        .getByRole('button', { name: `Zamknij zlecenie nr ${order.id}`, exact: true })
        .click();
      await saved;
      await expect(page.getByTestId('close-error')).toContainText(/.+/);
      releaseTimedOutResponse();
      await expect(page.getByTestId('orders-count')).toHaveText('214');
      const pending = await page.evaluate(
        (key) => sessionStorage.getItem(key),
        pendingClosuresStorageKey,
      );
      expect(JSON.parse(pending!)).toEqual([
        { orderId: order.id, key: attempts[0].key, closePrice: 67250.25 },
      ]);
      currentBid = 68250.25;
      await page.reload();
      await expectSubscribed(page);
      await expect(page.getByTestId('orders-count')).toHaveText('213');
      await expectNoClosedHistory(page);
      await expect(page.getByTestId('pending-close-operation')).toHaveAttribute(
        'data-order-id',
        String(order.id),
      );
      expect(
        await page.evaluate((key) => sessionStorage.getItem(key), pendingClosuresStorageKey),
      ).toBe(pending);
      if (recovery === 'retry') {
        // A missing lookup is inconclusive and must retain exactly the same intent.
        const lookupUrl = `${closeUrl}/operations/${attempts[0].key}`;
        await page.route(lookupUrl, (route) =>
          route.fulfill({
            status: 404,
            json: { message: 'Not found' },
            headers: { 'Access-Control-Allow-Origin': '*' },
          }),
        );
        const missingLookup = page.waitForResponse(lookupUrl);
        await page.getByTestId('resolve-close').click();
        expect((await missingLookup).status()).toBe(404);
        await expect(page.getByTestId('close-error')).toContainText(/.+/);
        expect(
          await page.evaluate((key) => sessionStorage.getItem(key), pendingClosuresStorageKey),
        ).toBe(pending);
        await page.unroute(lookupUrl);
        await page.getByTestId('retry-close').click();
        await expect(page.getByTestId('pending-close')).toHaveCount(0);
        expect(attempts).toHaveLength(2);
        expect(attempts[1]).toEqual(attempts[0]);
      } else {
        const resolved = page.waitForResponse(`${closeUrl}/operations/${attempts[0].key}`);
        await page.getByTestId('resolve-close').click();
        expect((await resolved).status()).toBe(200);
        await expect(page.getByTestId('pending-close')).toHaveCount(0);
        expect(attempts).toHaveLength(1);
      }
      await expect(page.getByTestId('orders-count')).toHaveText('213');
      await expectNoClosedHistory(page);
      await expect(
        page
          .locator('.notification-message')
          .filter({ hasText: `Zamknięto zlecenie nr ${order.id}` }),
      ).toBeVisible();
      expect(
        await page.evaluate((key) => sessionStorage.getItem(key), pendingClosuresStorageKey),
      ).toBeNull();
      expect(orderListRequests).toEqual(Array(4).fill(openOrdersUrl));
      expect((await (await request.get(`${ordersUrl}?status=closed`)).json()).data).toEqual([
        attempts[0].order,
      ]);
      const pool = new Pool({ connectionString: databaseUrl });
      try {
        const result = await pool.query(
          `SELECT
          (SELECT count(*)::int FROM public.order_closures WHERE order_id = $1) AS closures,
          (SELECT count(*)::int FROM public.order_closure_operations WHERE order_id = $1) AS operations`,
          [order.id],
        );
        expect(result.rows).toEqual([{ closures: 1, operations: 1 }]);
      } finally {
        await pool.end();
      }
    } finally {
      releaseTimedOutResponse();
      try {
        await page.unrouteAll({ behavior: 'wait' });
      } finally {
        await cleanupCreationKeys([...keys]);
      }
    }
  });
}

test('a mixed group refresh removes the confirmed row and retains the unknown attempt', async ({
  page,
  request,
}) => {
  const keys = new Set<string>();
  const symbol = 'FILUSD';
  const orderListRequests = observeOrderListRequests(page);
  const seeded = (
    (await (await request.get(openOrdersUrl)).json()) as { data: SavedOrder[] }
  ).data.filter((order) => order.symbol === symbol);
  expect(seeded).toHaveLength(1);
  const uncertainOrder = seeded[0];

  try {
    await openFilledOrderForm(page);
    await page.getByLabel('Symbol', { exact: true }).selectOption(symbol);
    const confirmedOrder = await createOrderToClose(page, keys);
    const confirmedCloseUrl = `${ordersUrl}/${confirmedOrder.id}/close`;
    const uncertainCloseUrl = `${ordersUrl}/${uncertainOrder.id}/close`;
    await page.route(uncertainCloseUrl, (route) => route.abort('connectionreset'));
    const confirmed = page.waitForResponse(confirmedCloseUrl);
    const uncertain = page.waitForRequest(uncertainCloseUrl);

    await page.getByRole('button', { name: `Zamknij grupę ${symbol}`, exact: true }).click();
    expect((await confirmed).status()).toBe(201);
    const originalAttempt = await uncertain;
    const key = originalAttempt.headers()['idempotency-key'];
    expect(key).toMatch(uuidPattern);
    expect(originalAttempt.postDataJSON()).toEqual({ closePrice: 67250.25 });
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expect(
      page.getByRole('button', { name: `Zamknij zlecenie nr ${confirmedOrder.id}`, exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: `Zamknij zlecenie nr ${uncertainOrder.id}`, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(`Zamknięto zlecenie nr ${confirmedOrder.id}`, { exact: true }),
    ).toBeVisible();

    const pending = page.getByTestId('pending-close-operation');
    await expect(pending).toHaveCount(1);
    await expect(pending).toHaveAttribute('data-order-id', String(uncertainOrder.id));
    await expect(pending).toContainText(key!);
    const stored = await page.evaluate(
      (storageKey) => sessionStorage.getItem(storageKey),
      pendingClosuresStorageKey,
    );
    expect(JSON.parse(stored!)).toEqual([
      { orderId: uncertainOrder.id, key, closePrice: 67250.25 },
    ]);

    const lookup = page.waitForResponse(`${uncertainCloseUrl}/operations/${key}`);
    await pending.getByTestId('resolve-close').click();
    expect((await lookup).status()).toBe(404);
    await expect(page.getByTestId('close-error')).toContainText(/.+/);
    await expect(pending.getByTestId('retry-close')).toBeEnabled();
    expect(
      await page.evaluate(
        (storageKey) => sessionStorage.getItem(storageKey),
        pendingClosuresStorageKey,
      ),
    ).toBe(stored);
    expect(orderListRequests).toEqual(Array(3).fill(openOrdersUrl));
  } finally {
    try {
      await page.unrouteAll({ behavior: 'wait' });
    } finally {
      await cleanupCreationKeys([...keys]);
    }
  }
});

test('replaying a lost creation response after another tab closed it keeps it out of open orders', async ({
  page,
  request,
}) => {
  const keys = new Set<string>();
  const orderListRequests = observeOrderListRequests(page);
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
  let committed!: (order: SavedOrder) => void;
  const saved = new Promise<SavedOrder>((resolve) => (committed = resolve));
  let attempts = 0;
  await page.route(ordersUrl, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const key = route.request().headers()['idempotency-key'];
    if (key) keys.add(key);
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    attempts++;
    if (attempts === 1) {
      committed(((await response.json()) as { data: SavedOrder }).data);
      await route.abort('connectionreset');
    } else await route.fulfill({ response });
  });
  try {
    await openFilledOrderForm(page);
    await page
      .getByTestId('order-form')
      .getByRole('button', { name: 'Dodaj zlecenie', exact: true })
      .click();
    const order = await saved;
    await expect(page.getByTestId('order-form').getByRole('alert')).toContainText(/.+/);
    const closed = await request.post(`${ordersUrl}/${order.id}/close`, {
      headers: { 'Idempotency-Key': randomUUID() },
      data: { closePrice: 68000.25 },
    });
    expect(closed.status()).toBe(201);
    const closedOrder = ((await closed.json()) as { data: SavedClosedOrder }).data;
    await page.reload();
    await expectSubscribed(page);
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expectNoClosedHistory(page);
    await expect(page.getByTestId('retry-order')).toBeVisible();
    await page.route(openOrdersUrl, async (route) => {
      await refreshGate;
      await route.continue();
    });
    const refresh = page.waitForRequest(openOrdersUrl);
    await page.getByTestId('retry-order').click();
    await refresh;
    await expect(page.getByTestId('order-form')).toBeVisible();
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    releaseRefresh();
    await expect(page.getByTestId('order-form')).toHaveCount(0);
    expect(attempts).toBe(2);
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expect(
      page.getByRole('button', { name: `Zamknij zlecenie nr ${order.id}`, exact: true }),
    ).toHaveCount(0);
    await expectNoClosedHistory(page);
    expect(orderListRequests).toEqual(Array(3).fill(openOrdersUrl));
    expect((await (await request.get(`${ordersUrl}?status=closed`)).json()).data).toEqual([
      closedOrder,
    ]);
  } finally {
    releaseRefresh();
    try {
      await page.unrouteAll({ behavior: 'wait' });
    } finally {
      await cleanupCreationKeys([...keys]);
    }
  }
});

async function cleanupCreationKeys(keys: readonly string[]): Promise<void> {
  if (!keys.length) return;
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    // Locate only this test's orders, including commits whose response was lost.
    // The foreign key cascades removal of their idempotency registry entries.
    await pool.query(
      `DELETE FROM public.orders WHERE id IN (
        SELECT order_id FROM public.order_creations
        WHERE scope = $1 AND key = ANY($2::uuid[])
      )`,
      ['POST /orders', keys],
    );
    // Also remove an orphan reservation if a failing API implementation left one.
    await pool.query(
      'DELETE FROM public.order_creations WHERE scope = $1 AND key = ANY($2::uuid[])',
      ['POST /orders', keys],
    );
  } finally {
    await pool.end();
  }
}

async function verifyDatabase(phase: string): Promise<void> {
  console.log(`Database ${phase}: checking all persisted values against fixtures (read only).`);
  await verifySeedSnapshot(databaseUrl);
}

test.beforeAll(async () => {
  await verifyDatabase('before E2E');
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const {
      rows: [owner],
    } = await pool.query("SELECT id FROM users WHERE login = 'demo-a'");
    pendingClosuresStorageKey = 'trading-orders.pending-closures.v2.' + owner.id;
    pendingOrderStorageKey = 'trading-orders.pending-order.v2.' + owner.id;
  } finally {
    await pool.end();
  }
});
// Also runs after a failed browser assertion. Tests clean up only their own rows;
// these hooks compare the full snapshot without reseeding or resetting tables.
test.afterAll(async () => verifyDatabase('after E2E'));

test('real API returns all seeded records from the three GET endpoints', async ({ request }) => {
  // This fixture has its own API context, outside browser Transfer Cache observation.
  const orders = await request.get('http://localhost:4000/api/orders');
  expect(orders.status(), 'GET /orders HTTP status').toBe(200);
  expect((await orders.json()).data, 'GET /orders records').toHaveLength(213);

  const staleAccount = await request.get(ordersUrl, {
    headers: { 'X-Expected-Order-Owner': '0' },
  });
  expect(staleAccount.status()).toBe(401);
  expect(staleAccount.headers()['cache-control']).toBe('private, no-store');

  const instruments = await request.get('http://localhost:4000/api/instruments');
  expect(instruments.status(), 'GET /instruments HTTP status').toBe(200);
  expect(await instruments.json(), 'GET /instruments records').toHaveLength(108);

  const contractTypes = await request.get('http://localhost:4000/api/contract-types');
  expect(contractTypes.status(), 'GET /contract-types HTTP status').toBe(200);
  expect(await contractTypes.json(), 'GET /contract-types records').toHaveLength(6);
});

function observeHydration(page: Page) {
  const apiRequests: string[] = [];
  const pageErrors: string[] = [];

  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === appOrigin && url.pathname.startsWith('/api/')) {
      apiRequests.push(request.method() + ' ' + url.pathname + url.search);
    }
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type()) && /NG05\d+|hydrat/i.test(message.text())) {
      pageErrors.push(message.text());
    }
  });

  return { apiRequests, pageErrors };
}

async function readSsr(page: Page, response: Response | null) {
  expect(response, 'Main document response').not.toBeNull();
  expect(response!.status(), 'SSR HTTP status').toBe(200);
  expect(response!.headers()['content-type']).toContain('text/html');
  expect(response!.headers()['cache-control']).toBe('private, no-store');

  const html = await response!.text();
  const snapshot = await page.evaluate((source) => {
    const document = new DOMParser().parseFromString(source, 'text/html');
    const text = (testId: string) =>
      document.querySelector('[data-testid="' + testId + '"]')?.textContent?.trim() ?? null;
    return {
      view: {
        account: text('account-login'),
        orders: text('orders-count'),
        groups: text('groups-count'),
        groupsRendered: document.querySelectorAll('tr.group-row').length,
      },
      state: JSON.parse(document.querySelector('script#ng-state')?.textContent ?? '{}') as {
        'auth-session'?: { user: { login: string; id: number }; remainingMs: number } | null;
        'open-orders'?: { orders: SavedOrder[] };
      },
    };
  }, html);
  return { ...snapshot, html };
}

async function interactWithHydratedDashboard(page: Page) {
  await expectSubscribed(page);
  const addOrder = page.getByTestId('add-order');
  await expect(async () => {
    await addOrder.click();
    await expect(addOrder).toHaveAttribute('aria-expanded', 'true', { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await expect(page.getByTestId('order-form')).toBeVisible();
  await page.getByTestId('cancel-order').click();
  await expect(page.getByTestId('order-form')).toHaveCount(0);
  await expect(addOrder).toHaveAttribute('aria-expanded', 'false');
  await expect(addOrder).toBeFocused();
}

async function finishRendering(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

test('renders and hydrates the anonymous login without issuing a session', async ({ context }) => {
  const page = await context.newPage();
  const observed = observeHydration(page);
  const response = await page.goto('/');
  const ssr = await readSsr(page, response);
  expect(ssr.html.includes('Zaloguj się'), 'Document renders sign-in').toBe(true);
  expect(ssr.view).toMatchObject({ account: null, orders: null, groups: null, groupsRendered: 0 });
  expect(ssr.state['auth-session'] === null, 'Document transfers anonymous auth state').toBe(true);
  expect('open-orders' in ssr.state, 'Document omits private orders state').toBe(false);
  expect('set-cookie' in response!.headers(), 'Document omits Set-Cookie').toBe(false);

  await expect(page.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
  await finishRendering(page);
  expect(observed).toEqual({ apiRequests: [], pageErrors: [] });
  expect((await context.cookies()).map(({ name }) => name)).toEqual([]);
});

test('isolates private SSR and reuses hydration dictionaries before one subscription synchronization', async ({
  browser,
}) => {
  const [contextA, contextB] = await Promise.all(
    Array.from({ length: 2 }, () => browser.newContext({ baseURL: appOrigin })),
  );
  const key = randomUUID();
  try {
    await Promise.all([login(contextA.request), login(contextB.request, 'b')]);
    const write = await writeHeaders(contextB.request);
    const created = await contextB.request.post(ordersUrl, {
      headers: { ...write, 'Idempotency-Key': key },
      data: { symbol: 'BTCUSD', side: 'SELL', size: 0.125, openPrice: 67250.25 },
    });
    expect(created.status()).toBe(201);
    const orderB = ((await created.json()) as { data: SavedOrder }).data;
    const orderAId = 1203384;

    const pages = await Promise.all([contextA.newPage(), contextB.newPage()]);
    const observed = pages.map(observeHydration);
    const documents = await Promise.all(
      pages.map(async (page) => readSsr(page, await page.goto('/'))),
    );
    const contexts = [contextA, contextB];
    for (const [index, ssr] of documents.entries()) {
      const isA = index === 0;
      const account = isA ? 'demo-a' : 'demo-b';
      const count = isA ? 213 : 1;
      const groups = isA ? 108 : 1;
      const groupLabel = groups + ' symboli';
      const ownOrderId = isA ? orderAId : orderB.id;
      const otherOrderId = isA ? orderB.id : orderAId;
      const otherAccount = isA ? 'demo-b' : 'demo-a';
      const [cookie] = await contexts[index].cookies();
      expect(
        cookie && {
          name: cookie.name,
          httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          path: cookie.path,
        },
      ).toEqual({ name: sessionCookie, httpOnly: true, sameSite: 'Lax', path: '/' });
      expect(ssr.view).toMatchObject({
        account,
        orders: String(count),
        groups: groupLabel,
        groupsRendered: groups,
      });
      expect(ssr.html.includes(cookie.value), 'Document omits the session cookie').toBe(false);
      expect(ssr.html.includes(write['X-CSRF-Token']), 'Document omits the CSRF token').toBe(false);
      expect(ssr.html.includes('>' + otherAccount + '<')).toBe(false);
      expect(ssr.html.includes(JSON.stringify(otherAccount))).toBe(false);
      const privateFields = /\$argon2id|trading\.sid=|"csrfToken"|"passwordHash"/;
      expect(privateFields.test(ssr.html), 'Document omits private session fields').toBe(false);
      expect(
        /\/api\/auth\/(?:me|csrf)|\/api\/orders\?status=open/.test(ssr.html),
        'HTTP Transfer Cache excludes auth and private orders',
      ).toBe(false);
      const transferred = ssr.state['auth-session'];
      expect(Object.keys(transferred ?? {}).sort()).toEqual(['remainingMs', 'user']);
      expect(Object.keys(transferred?.user ?? {}).sort()).toEqual(['id', 'login']);
      expect(transferred?.user?.login === account, 'State transfers the expected login').toBe(true);
      expect(typeof transferred?.user?.id).toBe('number');
      expect(typeof transferred?.remainingMs).toBe('number');
      const orders = ssr.state['open-orders']?.orders;
      expect(orders).toHaveLength(count);
      expect(orders).toEqual(expect.arrayContaining([expect.objectContaining({ id: ownOrderId })]));
      expect(orders).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: otherOrderId })]),
      );
      const publicReads = Object.values(ssr.state).flatMap((value) =>
        value && typeof value === 'object' && 'u' in value && typeof value.u === 'string'
          ? [new URL(value.u, appOrigin).pathname]
          : [],
      );
      expect(publicReads.sort()).toEqual(['/api/contract-types', '/api/instruments']);

      const page = pages[index];
      await interactWithHydratedDashboard(page);
      await expect(page.getByTestId('account-login')).toHaveText(account);
      await expect(page.getByTestId('orders-count')).toHaveText(String(count));
      await expect(page.getByTestId('groups-count')).toHaveText(groupLabel);
      const group = page.getByRole('button', { name: 'Rozwiń grupę BTCUSD', exact: true });
      if (await group.isVisible()) await group.click();
      await expect(page.getByRole('row', { name: new RegExp(String(ownOrderId)) })).toBeVisible();
      await expect(page.getByRole('row', { name: new RegExp(String(otherOrderId)) })).toHaveCount(
        0,
      );
      await finishRendering(page);
      expect(observed[index]).toEqual({
        apiRequests: ['GET /api/auth/csrf', 'GET /api/orders?status=open'],
        pageErrors: [],
      });
    }
    await pages[1].getByRole('button', { name: 'Wyloguj' }).click();
    await expect(pages[1].getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    expect((await contextB.request.get(appOrigin + '/api/auth/me')).status()).toBe(401);
    await expect(pages[0].getByTestId('account-login')).toHaveText('demo-a');
    expect((await contextA.request.get(appOrigin + '/api/auth/me')).status()).toBe(200);
  } finally {
    try {
      await Promise.all([logout(contextA.request), logout(contextB.request)]);
    } finally {
      await Promise.all([contextA.close(), contextB.close(), cleanupCreationKeys([key])]);
    }
  }
});

async function openFilledOrderForm(
  page: Page,
  bid: () => number | null = () => 67250.25,
): Promise<void> {
  // The quote server is outside the write/HTTP contract under test. Reply to
  // subscriptions locally so a disconnected external service cannot hide the form action.
  await page.routeWebSocket('wss://webquotes.geeksoft.pl/websocket/quotes', (socket) => {
    socket.onMessage((message) => {
      const subscription = JSON.parse(message.toString()) as { p: string; d: string[] };
      if (subscription.p !== '/subscribe/addlist') return;
      socket.send(JSON.stringify({ p: '/subscribe/addlist', i: 1 }));
      const price = bid();
      if (price === null) return;
      socket.send(
        JSON.stringify({
          p: '/quotes/subscribed',
          d: subscription.d.map((symbol) => ({
            s: symbol,
            b: price,
            a: price + 1,
            t: Date.now() / 1000,
          })),
        }),
      );
    });
  });
  await page.goto('/');
  await expectSubscribed(page);
  const addOrder = page.getByTestId('add-order');
  await expect(async () => {
    await addOrder.click();
    await expect(addOrder).toHaveAttribute('aria-expanded', 'true', { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  // Opening the panel starts a lazy import; wait for its view before editing.
  await expect(page.getByTestId('order-form')).toBeVisible();
  await page.getByLabel('Symbol', { exact: true }).selectOption('BTCUSD');
  await page.getByLabel('Strona', { exact: true }).selectOption('SELL');
  await page.getByLabel('Wolumen', { exact: true }).fill('0,125');
  await expect(
    page.getByTestId('order-form').getByRole('button', { name: 'Dodaj zlecenie', exact: true }),
  ).toBeEnabled();
}

test('the form leaves the opening time to the server', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === ordersUrl) posts.push(request.url());
  });
  await openFilledOrderForm(page);
  const submit = page
    .getByTestId('order-form')
    .getByRole('button', { name: 'Dodaj zlecenie', exact: true });
  await expect(page.locator('#order-time')).toHaveCount(0);
  await expect(page.getByLabel('Czas otwarcia', { exact: true })).toHaveCount(0);
  await expect(submit).toBeEnabled();
  expect(posts).toEqual([]);
});

test('an order appears only after the real POST response and survives a reload', async ({
  page,
  request,
}) => {
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  let resolveSaved!: (value: CapturedCreation) => void;
  let rejectSaved!: (error: unknown) => void;
  const saved = new Promise<CapturedCreation>((resolve, reject) => {
    resolveSaved = resolve;
    rejectSaved = reject;
  });
  const createdKeys = new Set<string>();

  await page.route('http://localhost:4000/api/orders', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const key = route.request().headers()['idempotency-key'];
    if (key) createdKeys.add(key);
    try {
      const response = await route.fetch();
      const body = (await response.json()) as { data: SavedOrder };
      resolveSaved({
        order: body.data,
        status: response.status(),
        input: route.request().postDataJSON(),
        key,
      });
      // PostgreSQL has committed, but the browser has not received confirmation.
      await responseGate;
      await route.fulfill({ response });
    } catch (error) {
      rejectSaved(error);
      await route.abort();
    }
  });

  try {
    await openFilledOrderForm(page);
    // ETHUSD starts below BTCUSD; a new member must move its whole group first.
    await page.getByLabel('Symbol', { exact: true }).selectOption('ETHUSD');
    const beforeSubmit = Date.now();
    await page
      .getByTestId('order-form')
      .getByRole('button', { name: 'Dodaj zlecenie', exact: true })
      .click();
    const { order, status, input, key } = await saved;
    expect(status).toBe(201);
    expect(key, 'Each new order carries a UUID idempotency key').toMatch(uuidPattern);
    expect(input).toEqual({
      symbol: 'ETHUSD',
      side: 'SELL',
      size: 0.125,
      openPrice: 67250.25,
    });
    expect(order).toMatchObject({ ...(input as object), swap: 0 });
    expect(Number.isSafeInteger(order.id)).toBe(true);
    expect(Number.isSafeInteger(order.openTime)).toBe(true);
    expect(order.openTime).toBeGreaterThanOrEqual(beforeSubmit);
    expect(order.openTime).toBeLessThanOrEqual(Date.now());
    const displayedTime = await page.evaluate((timestamp) => {
      const date = new Date(timestamp);
      const pad = (value: number) => String(value).padStart(2, '0');
      return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }, order.openTime);
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expect(page.getByTestId('order-form')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Zapisywanie…', exact: true })).toBeDisabled();
    await expect(page.getByTestId('cancel-order')).toBeDisabled();
    releaseResponse();

    await expect(page.getByTestId('orders-count')).toHaveText('214');
    await expect(page.getByTestId('order-form')).toHaveCount(0);
    await expect(page.locator('tr.group-row').first().locator('.group-toggle')).toContainText(
      'ETHUSD',
    );
    await expect(page.locator('tr.order-row').first().locator('.order-id')).toHaveText(
      String(order.id),
    );
    await expect(page.getByRole('row', { name: new RegExp(`\\b${order.id}\\b`) })).toBeVisible();
    await expect(
      page.getByRole('row', { name: new RegExp(`\\b${order.id}\\b`) }).locator('.date'),
    ).toHaveText(displayedTime);
    const persisted = await request.get('http://localhost:4000/api/orders');
    expect(persisted.status()).toBe(200);
    expect((await persisted.json()).data).toContainEqual(order);
    const reloaded = await page.reload();
    expect(reloaded?.status()).toBe(200);
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    await expect(page.locator('tr.group-row').first().locator('.group-toggle')).toContainText(
      'ETHUSD',
    );
    await expect(async () => {
      await page.getByRole('button', { name: 'Rozwiń grupę ETHUSD', exact: true }).click();
      await expect(
        page.getByRole('button', { name: 'Zwiń grupę ETHUSD', exact: true }),
      ).toHaveAttribute('aria-expanded', 'true', { timeout: 500 });
    }).toPass({ timeout: 10_000 });
    await expect(page.locator('tr.order-row').first().locator('.order-id')).toHaveText(
      String(order.id),
    );
    await expect(
      page.getByRole('row', { name: new RegExp(`\\b${order.id}\\b`) }).locator('.date'),
    ).toHaveText(displayedTime);
  } finally {
    releaseResponse();
    try {
      if (!page.isClosed()) await page.unrouteAll({ behavior: 'wait' });
    } finally {
      await cleanupCreationKeys([...createdKeys]);
    }
  }
});

test('a real API rejection leaves the form open and never adds a client-only order', async ({
  page,
  request,
}) => {
  await page.route('http://localhost:4000/api/orders', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    // Simulate an instrument disappearing after the initial data load. The real
    // Nest endpoint supplies the error and must not insert an order.
    const response = await route.fetch({
      postData: { ...route.request().postDataJSON(), symbol: 'E2E_UNKNOWN_INSTRUMENT' },
    });
    await route.fulfill({ response });
  });

  await openFilledOrderForm(page);
  const rejected = page.waitForResponse(
    (response) =>
      response.url() === 'http://localhost:4000/api/orders' &&
      response.request().method() === 'POST',
  );
  await page
    .getByTestId('order-form')
    .getByRole('button', { name: 'Dodaj zlecenie', exact: true })
    .click();
  expect((await rejected).status()).toBe(404);
  await expect(page.getByTestId('order-form')).toBeVisible();
  await expect(page.getByTestId('order-form').getByRole('alert')).toContainText(/.+/);
  await expect(page.getByTestId('orders-count')).toHaveText('213');
  await expect(page.getByLabel('Symbol', { exact: true })).toHaveValue('BTCUSD');
  await expect(page.getByLabel('Wolumen', { exact: true })).toHaveValue('0,125');
  await expect(page.locator('#order-time')).toHaveCount(0);
  await expect(
    page.getByTestId('order-form').getByRole('button', { name: 'Dodaj zlecenie', exact: true }),
  ).toBeEnabled();
  const persisted = await request.get('http://localhost:4000/api/orders');
  expect(persisted.status()).toBe(200);
  expect((await persisted.json()).data).toHaveLength(213);
});

test('concurrent POSTs with one idempotency key create exactly one persisted order', async ({
  request,
}) => {
  const key = randomUUID();
  const input = {
    symbol: 'BTCUSD',
    side: 'SELL',
    size: 0.125,
    openPrice: 67250.25,
  };

  try {
    // Wait for every request even when one fails, so cleanup cannot race an INSERT.
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        request.post(ordersUrl, {
          headers: { 'Idempotency-Key': key },
          data: input,
          timeout: 10_000,
        }),
      ),
    );
    const responses = attempts.map((attempt) => {
      if (attempt.status === 'rejected') throw attempt.reason;
      return attempt.value;
    });
    const bodies = await Promise.all(
      responses.map(async (response) => {
        expect(response.status()).toBe(201);
        return (await response.json()) as { data: SavedOrder };
      }),
    );
    for (const body of bodies) expect(body).toEqual(bodies[0]);
    expect(bodies[0].data).toMatchObject({ ...input, swap: 0 });
    expect(Number.isSafeInteger(bodies[0].data.id)).toBe(true);

    // A later replay has the same contract as the requests racing the first INSERT.
    const replay = await request.post(ordersUrl, {
      headers: { 'Idempotency-Key': key },
      data: input,
    });
    expect(replay.status()).toBe(201);
    expect(await replay.json()).toEqual(bodies[0]);
    const persisted = await request.get(ordersUrl);
    expect(persisted.status()).toBe(200);
    const orders = (await persisted.json()).data as SavedOrder[];
    expect(orders).toHaveLength(214);
    expect(orders.filter((order) => order.id === bodies[0].data.id)).toEqual([bodies[0].data]);
  } finally {
    await cleanupCreationKeys([key]);
  }
});

test('POST rejects client-assigned id and openTime without persisting an operation', async ({
  request,
}) => {
  const keys: string[] = [];
  const input = { symbol: 'BTCUSD', side: 'BUY', size: 0.125, openPrice: 67250.25 };
  try {
    for (const extra of [{ id: 99 }, { openTime: 0 }]) {
      const key = randomUUID();
      keys.push(key);
      const response = await request.post(ordersUrl, {
        headers: { 'Idempotency-Key': key },
        data: { ...input, ...extra },
      });
      expect(response.status()).toBe(400);
    }
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const persisted = await pool.query(
        'SELECT count(*)::int AS count FROM public.order_creations WHERE scope = $1 AND key = ANY($2::uuid[])',
        ['POST /orders', keys],
      );
      expect(persisted.rows).toEqual([{ count: 0 }]);
    } finally {
      await pool.end();
    }
    const orders = await request.get(ordersUrl);
    expect(orders.status()).toBe(200);
    expect((await orders.json()).data).toHaveLength(213);
  } finally {
    await cleanupCreationKeys(keys);
  }
});

test('a committed legacy pending survives closing and reload and resolves the original operation without another write', async ({
  page,
  request,
}) => {
  const key = randomUUID();
  const legacyRequest = {
    symbol: 'BTCUSD',
    side: 'SELL',
    size: 0.0000001,
    openPrice: 67250.25,
    openTime: Date.parse('2025-01-15T10:20:30.123Z'),
  };
  const requestHash = createHash('sha256').update(JSON.stringify(legacyRequest)).digest('hex');
  const pending = JSON.stringify({ key, request: legacyRequest });
  const pool = new Pool({ connectionString: databaseUrl });
  let order: SavedOrder;
  try {
    const client = await pool.connect();
    try {
      // Reproduce the durable result produced by the previous five-field contract.
      // Both rows commit together, just as they did in the previous API version.
      await client.query('BEGIN');
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO public.orders (symbol, side, size, open_price, open_time, swap, user_id)
         VALUES ($1, $2, $3, $4, $5, 0, (SELECT id FROM users WHERE login = 'demo-a')) RETURNING id`,
        [
          legacyRequest.symbol,
          legacyRequest.side,
          legacyRequest.size,
          legacyRequest.openPrice,
          new Date(legacyRequest.openTime),
        ],
      );
      order = { id: Number(inserted.rows[0].id), ...legacyRequest, swap: 0 };
      expect(Number.isSafeInteger(order.id)).toBe(true);
      await client.query(
        `INSERT INTO public.order_creations
         (scope, key, request_hash, status_code, response_body, order_id, user_id)
         VALUES ($1, $2, $3, 201, $4::jsonb, $5, (SELECT user_id FROM orders WHERE id = $5))`,
        ['POST /orders', key, requestHash, JSON.stringify({ data: order }), order.id],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const writes: string[] = [];
    page.on('request', (outgoing) => {
      if (outgoing.method() === 'POST' && outgoing.url() === ordersUrl) {
        writes.push(outgoing.url());
      }
    });
    await page.goto('/');
    await page.evaluate((stored) => {
      sessionStorage.setItem('trading-orders.pending-order.v1', stored);
    }, pending);
    await page.reload();
    const legacyPanel = page.getByTestId('legacy-pending');
    await expect(legacyPanel).toBeVisible();
    await expect(legacyPanel).not.toContainText(key);
    await expect(page.getByTestId('order-form')).toHaveCount(0);
    await expect(page.getByTestId('orders-count')).toHaveText('214');

    // Hiding and opening cannot replace a legacy operation with a fresh UUID.
    await legacyPanel.getByRole('button', { name: 'Zamknij formularz', exact: true }).click();
    await expect(legacyPanel).toHaveCount(0);
    expect(
      await page.evaluate(() => sessionStorage.getItem('trading-orders.pending-order.v1')),
    ).toBe(pending);
    await page.getByTestId('add-order').click();
    await expect(legacyPanel).toBeVisible();
    await expect(page.getByTestId('order-form')).toHaveCount(0);
    await page.reload();
    await expect(legacyPanel).toBeVisible();
    expect(
      await page.evaluate(() => sessionStorage.getItem('trading-orders.pending-order.v1')),
    ).toBe(pending);

    const resolved = page.waitForResponse(
      (response) =>
        response.url() === `${ordersUrl}/operations/${key}` &&
        response.request().method() === 'GET',
    );
    await legacyPanel.getByRole('button', { name: 'Sprawdź wynik zlecenia', exact: true }).click();
    const result = await resolved;
    expect(result.status()).toBe(201);
    expect(await result.json()).toEqual({ data: order });
    await expect(legacyPanel).toHaveCount(0);
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    expect(
      await page.evaluate(() => sessionStorage.getItem('trading-orders.pending-order.v1')),
    ).toBeNull();
    expect(writes).toEqual([]);

    const persisted = await request.get(ordersUrl);
    expect(persisted.status()).toBe(200);
    const orders = (await persisted.json()).data as SavedOrder[];
    expect(orders).toHaveLength(214);
    expect(orders.filter((item) => item.id === order.id)).toEqual([order]);
    const registry = await pool.query(
      `SELECT request_hash, response_body,
         (SELECT count(*)::int FROM public.orders WHERE id = $1) AS orders,
         (SELECT count(*)::int FROM public.order_creations WHERE scope = $2 AND key = $3) AS creations
       FROM public.order_creations WHERE scope = $2 AND key = $3`,
      [order.id, 'POST /orders', key],
    );
    expect(registry.rows).toEqual([
      { request_hash: requestHash, response_body: { data: order }, orders: 1, creations: 1 },
    ]);

    await page.getByTestId('add-order').click();
    await expect(page.getByTestId('order-form')).toBeVisible();
    await expect(legacyPanel).toHaveCount(0);
  } finally {
    await pool.end();
    await cleanupCreationKeys([key]);
  }
});

for (const scenario of [
  { recovery: 'close and reopen', size: '0,125', value: 0.125, quotes: true },
  { recovery: 'reload', size: '0,125', value: 0.125, quotes: true },
  { recovery: 'reload', size: '0,0000001', value: 0.0000001, quotes: false },
]) {
  test(`a lost POST response survives ${scenario.recovery} for size ${scenario.size} with the original request`, async ({
    page,
    request,
  }) => {
    let currentBid: number | null = 67250.25;
    const sentBids = new Set<number>();
    const keys = new Set<string>();
    const attempts: CapturedCreation[] = [];
    let resolveCommitted!: (creation: CapturedCreation) => void;
    let rejectCommitted!: (error: unknown) => void;
    const committed = new Promise<CapturedCreation>((resolve, reject) => {
      resolveCommitted = resolve;
      rejectCommitted = reject;
    });

    await page.route(ordersUrl, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      const key = route.request().headers()['idempotency-key'];
      if (key) keys.add(key);
      try {
        const response = await route.fetch();
        const body = (await response.json()) as { data: SavedOrder };
        const creation: CapturedCreation = {
          order: body.data,
          status: response.status(),
          input: route.request().postDataJSON(),
          key,
        };
        attempts.push(creation);
        if (attempts.length === 1) {
          // The real server committed; only its response to the browser is lost.
          await route.abort('connectionreset');
          resolveCommitted(creation);
        } else {
          await route.fulfill({ response });
        }
      } catch (error) {
        rejectCommitted(error);
        await route.abort();
      }
    });

    try {
      await openFilledOrderForm(page, () => {
        if (currentBid !== null) sentBids.add(currentBid);
        return currentBid;
      });
      await page.getByLabel('Wolumen', { exact: true }).fill(scenario.size);
      await page
        .getByTestId('order-form')
        .getByRole('button', { name: 'Dodaj zlecenie', exact: true })
        .click();
      const first = await committed;
      expect(first.status).toBe(201);
      expect(first.key).toMatch(uuidPattern);
      expect(first.order.openPrice).toBe(67250.25);
      expect(first.order.size).toBe(scenario.value);
      expect(first.input).toEqual({
        symbol: 'BTCUSD',
        side: 'SELL',
        size: scenario.value,
        openPrice: 67250.25,
      });
      expect(Number.isSafeInteger(first.order.openTime)).toBe(true);
      await expect(page.getByTestId('order-form').getByRole('alert')).toContainText(/.+/);
      await expect(page.getByTestId('orders-count')).toHaveText('213');

      const storedPending = await page.evaluate(
        (key) => sessionStorage.getItem(key),
        pendingOrderStorageKey,
      );
      expect(storedPending).not.toBeNull();
      if (!scenario.quotes) {
        // A changed browser clock cannot replace the server's persisted opening time.
        await page.clock.setFixedTime(new Date('2100-01-01T00:00:00Z'));
      }
      // Both close controls must hide only the panel, retaining the uncertain intent.
      for (const control of [
        page.getByRole('button', { name: 'Zamknij formularz', exact: true }),
        page.getByTestId('cancel-order'),
      ]) {
        await control.click();
        await expect(page.getByTestId('order-form')).toHaveCount(0);
        expect(
          await page.evaluate((key) => sessionStorage.getItem(key), pendingOrderStorageKey),
        ).toBe(storedPending);
        await page.getByTestId('add-order').click();
        await expect(page.getByTestId('order-form')).toBeVisible();
      }
      if (scenario.recovery === 'reload') {
        // The reloaded list includes the committed order; retry must not append it again.
        // The small-volume case deliberately receives no quotes after reload.
        currentBid = scenario.quotes ? 68250.25 : null;
        const reloaded = await page.reload();
        expect(reloaded?.status()).toBe(200);
        await expect(page.getByTestId('orders-count')).toHaveText('214');
      }
      await expect(page.getByTestId('order-form')).toBeVisible();
      if (scenario.recovery === 'reload' && scenario.quotes) {
        await expect.poll(() => sentBids.has(68250.25)).toBe(true);
      }
      await expect(page.getByLabel('Symbol', { exact: true })).toHaveValue('BTCUSD');
      await expect(page.getByLabel('Strona', { exact: true })).toHaveValue('SELL');
      await expect(page.getByLabel('Wolumen', { exact: true })).toHaveValue(scenario.size);
      await expect(page.locator('#order-time')).toHaveCount(0);
      for (const field of ['Symbol', 'Strona', 'Wolumen']) {
        await expect(page.getByLabel(field, { exact: true })).toBeDisabled();
      }
      const retryButton = page.getByTestId('retry-order');
      await expect(retryButton).toHaveText('Ponów potwierdzenie');
      await expect(retryButton).toBeEnabled();
      const retried = page.waitForResponse(
        (response) => response.url() === ordersUrl && response.request().method() === 'POST',
      );
      await retryButton.click();
      expect((await retried).status()).toBe(201);
      await expect(page.getByTestId('order-form')).toHaveCount(0);
      await expect(page.getByTestId('orders-count')).toHaveText('214');
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(first);
      expect([...keys]).toEqual([first.key]);

      const persisted = await request.get(ordersUrl);
      expect(persisted.status()).toBe(200);
      const orders = (await persisted.json()).data as SavedOrder[];
      expect(orders).toHaveLength(214);
      expect(orders.filter((order) => order.id === first.order.id)).toEqual([first.order]);
      const pool = new Pool({ connectionString: databaseUrl });
      try {
        const result = await pool.query(
          `SELECT (SELECT count(*)::int FROM public.orders WHERE id = $1) AS orders,
                (SELECT count(*)::int FROM public.order_creations WHERE scope = $2 AND key = $3) AS creations`,
          [first.order.id, 'POST /orders', first.key],
        );
        expect(result.rows).toEqual([{ orders: 1, creations: 1 }]);
      } finally {
        await pool.end();
      }
      await page.reload();
      await expect(page.getByTestId('orders-count')).toHaveText('214');
      await expect(page.getByTestId('order-form')).toHaveCount(0);
    } finally {
      try {
        if (!page.isClosed()) await page.unrouteAll({ behavior: 'wait' });
      } finally {
        // Keys are captured before POST, even if no successful response reaches the test.
        await cleanupCreationKeys([...keys]);
      }
    }
  });
}

async function loginInPage(page: Page, account: 'a' | 'b') {
  await page.getByLabel('Login', { exact: true }).fill('demo-' + account);
  const password = process.env['DEMO_' + account.toUpperCase() + '_PASSWORD'];
  if (!password) throw new Error('Set the demo password for the E2E account.');
  // Playwright's fill() call log includes the typed value on a timeout.
  await page.getByLabel('Hasło', { exact: true }).evaluate((field, value) => {
    (field as HTMLInputElement).value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }, password);
  await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
  await expect(page.getByTestId('account-login')).toHaveText('demo-' + account);
}

test('shares the SSR account in parallel tabs and clears it after logout', async ({ context }) => {
  await login(context.request);
  const pages = await Promise.all([context.newPage(), context.newPage()]);
  try {
    const documents = await Promise.all(
      pages.map(async (page) => readSsr(page, await page.goto('/'))),
    );
    for (const document of documents) {
      expect(document.view).toMatchObject({
        account: 'demo-a',
        orders: '213',
        groups: '108 symboli',
      });
    }
    expect((await context.cookies(appOrigin)).map(({ name }) => name)).toEqual([sessionCookie]);

    await Promise.all(pages.map(interactWithHydratedDashboard));
    await pages[0].getByRole('button', { name: 'Wyloguj' }).click();
    await expect(pages[0].getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    expect((await context.request.get(appOrigin + '/api/auth/me')).status()).toBe(401);
    await expect(pages[1].getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    await expect(pages[1].getByTestId('account-login')).toHaveCount(0);
    await expect(pages[1].getByTestId('orders-count')).toHaveCount(0);
    await expect(pages[1].getByTestId('groups-count')).toHaveCount(0);
    await expect(pages[1].locator('tr.group-row')).toHaveCount(0);
    await expect(pages[1].getByTestId('order-form')).toHaveCount(0);
    await expect(pages[1].getByTestId('pending-close')).toHaveCount(0);
  } finally {
    await logout(context.request);
  }
});

test('synchronizes a changed account across two tabs and loads only its owned orders', async ({
  context,
}) => {
  const key = randomUUID();
  await login(context.request, 'b');
  const created = await context.request.post(ordersUrl, {
    headers: { ...(await writeHeaders(context.request)), 'Idempotency-Key': key },
    data: { symbol: 'BTCUSD', side: 'BUY', size: 0.25, openPrice: 67250.25 },
  });
  expect(created.status()).toBe(201);
  const orderB = ((await created.json()) as { data: SavedOrder }).data;
  await logout(context.request);
  await login(context.request, 'a');
  const [controller, follower] = await Promise.all([context.newPage(), context.newPage()]);
  try {
    await Promise.all([controller.goto('/'), follower.goto('/')]);
    await Promise.all([controller, follower].map(interactWithHydratedDashboard));
    for (const page of [controller, follower]) {
      await expect(page.getByTestId('account-login')).toHaveText('demo-a');
      await expect(page.getByTestId('orders-count')).toHaveText('213');
    }
    const observed = observeHydration(follower);
    await controller.getByRole('button', { name: 'Wyloguj' }).click();
    await expect(follower.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    await expect(follower.getByTestId('orders-count')).toHaveCount(0);
    await loginInPage(controller, 'b');

    for (const page of [controller, follower]) {
      await expect(page.getByTestId('account-login')).toHaveText('demo-b');
      await expect(page.getByTestId('orders-count')).toHaveText('1');
      await expect(page.getByTestId('groups-count')).toHaveText('1 symboli');
      await expect(page.locator('tr.group-row')).toHaveCount(1);
      await page.getByRole('button', { name: 'Rozwiń grupę BTCUSD', exact: true }).click();
      await expect(page.getByRole('row', { name: new RegExp(String(orderB.id)) })).toBeVisible();
      await expect(page.getByRole('row', { name: /1203384/ })).toHaveCount(0);
      await expect(page.getByTestId('pending-close')).toHaveCount(0);
      await expect(page.getByTestId('order-form')).toHaveCount(0);
    }
    expect(observed.apiRequests).toContain('GET /api/auth/me');
    expect(observed.apiRequests).toContain('GET /api/orders?status=open');
    expect(observed.apiRequests.some((request) => request.startsWith('POST '))).toBe(false);
    expect(observed.pageErrors).toEqual([]);
  } finally {
    try {
      await logout(context.request);
    } finally {
      await cleanupCreationKeys([key]);
    }
  }
});

test('a real 401 after backend revocation clears private state in both shared-session tabs', async ({
  page,
  context,
}) => {
  const keys = new Set<string>();
  const follower = await context.newPage();
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    // This successful write caches the session's CSRF token before it is revoked.
    await openFilledOrderForm(page);
    const order = await createOrderToClose(page, keys);
    await follower.goto('/');
    await interactWithHydratedDashboard(follower);
    for (const tab of [page, follower]) {
      await expect(tab.getByTestId('account-login')).toHaveText('demo-a');
      await expect(tab.getByTestId('orders-count')).toHaveText('214');
    }
    const cookie = (await context.cookies()).find(({ name }) => name === sessionCookie);
    expect(Boolean(cookie), 'Shared authenticated cookie exists').toBe(true);
    const digest = createHmac('sha256', process.env['SESSION_SECRET']!)
      .update(cookie!.value)
      .digest('hex');
    const revoked = await pool.query('DELETE FROM sessions WHERE digest = $1', [digest]);
    expect(revoked.rowCount).toBe(1);

    const closeUrl = `${ordersUrl}/${order.id}/close`;
    const rejected = page.waitForResponse(closeUrl);
    await page
      .getByRole('button', { name: `Zamknij zlecenie nr ${order.id}`, exact: true })
      .click();
    expect((await rejected).status()).toBe(401);
    for (const tab of [page, follower]) {
      await expect(tab.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
      await expect(tab.getByTestId('account-login')).toHaveCount(0);
      await expect(tab.getByTestId('orders-count')).toHaveCount(0);
      await expect(tab.getByTestId('groups-count')).toHaveCount(0);
      await expect(tab.locator('tr.group-row')).toHaveCount(0);
      await expect(tab.getByTestId('pending-close')).toHaveCount(0);
      await expect(tab.getByTestId('add-order')).toHaveCount(0);
    }
    expect((await context.request.get(appOrigin + '/api/auth/me')).status()).toBe(401);
    // Client cancellation never proves that a write was rolled back.
    expect(
      await page.evaluate((key) => sessionStorage.getItem(key), pendingClosuresStorageKey),
    ).not.toBeNull();
  } finally {
    try {
      await pool.end();
    } finally {
      await cleanupCreationKeys([...keys]);
    }
  }
});

test('hydrates an expiring SSR session without retrying initial reads and removes its dashboard', async ({
  page,
  context,
}) => {
  const [cookie] = await context.cookies();
  expect(cookie.name).toBe(sessionCookie);
  const digest = createHmac('sha256', process.env['SESSION_SECRET']!)
    .update(cookie.value)
    .digest('hex');
  const pool = new Pool({ connectionString: databaseUrl });
  const observed = observeHydration(page);
  try {
    const expiry = await pool.query(
      "UPDATE sessions SET expires_at = clock_timestamp() + interval '4 seconds' WHERE digest = $1",
      [digest],
    );
    expect(expiry.rowCount).toBe(1);
    await page.route(appOrigin + '/', async (route) => {
      const document = await route.fetch();
      // Hold the already-rendered document until the server rejects the real session.
      await expect
        .poll(async () => (await context.request.get(appOrigin + '/api/auth/me')).status())
        .toBe(401);
      await route.fulfill({ response: document });
    });
    const ssr = await readSsr(page, await page.goto('/'));
    expect(ssr.view).toMatchObject({ account: 'demo-a', orders: '213' });
    expect((ssr.state['auth-session']?.remainingMs ?? 0) > 0, 'Session still had time at SSR').toBe(
      true,
    );
    await expect(page.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    await expect(page.getByTestId('orders-count')).toHaveCount(0);
    await finishRendering(page);
    // The after-render channel may request CSRF before the local expiry timer
    // runs. An expired owner must never trigger another private orders read.
    expect(observed.apiRequests.every((request) => request === 'GET /api/auth/csrf')).toBe(true);
    expect(observed.apiRequests.length).toBeLessThanOrEqual(1);
    expect(observed.pageErrors).toEqual([]);
  } finally {
    await pool.query('DELETE FROM sessions WHERE digest = $1', [digest]).finally(() => pool.end());
  }
});

test('submits the new login when the server still has the old session', async ({ context }) => {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
  await login(context.request, 'a');

  try {
    await loginInPage(page, 'b');
    await expect(page.getByTestId('orders-count')).toHaveText('0');
    await page.reload();
    await expect(page.getByTestId('account-login')).toHaveText('demo-b');
  } finally {
    await logout(context.request);
  }
});

test('a stale tab cannot log out the other account in the shared session', async ({ page }) => {
  // Deliberately lose the revocation signal to retain the old UI context. The
  // active-channel account replacement is covered in orders-sync.spec.ts.
  await page.routeWebSocket(/\/api\/orders-socket\/?\?/, (browser) => {
    const server = browser.connectToServer();
    server.onMessage((message) => {
      const frame = message.toString();
      if (
        !frame.includes('"orders.session-ended"') &&
        !frame.includes('"orders.changed"') &&
        !frame.startsWith('41/orders') &&
        frame !== '1'
      )
        browser.send(message);
    });
    server.onClose(() => {
      /* Keep the stale tab unaware of session revocation. */
    });
  });
  await page.goto('/');
  await interactWithHydratedDashboard(page);
  await expect(page.getByTestId('account-login')).toHaveText('demo-a');
  await login(page.request, 'b');
  const observed = observeHydration(page);
  await page.getByRole('button', { name: 'Wyloguj' }).click();
  await expect(page.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
  await expect(page.getByTestId('account-login')).toHaveCount(0);
  expect(observed.apiRequests).toEqual(['GET /api/auth/csrf']);

  const me = await page.request.get(appOrigin + '/api/auth/me');
  expect(me.status()).toBe(200);
  expect((await me.json()).login === 'demo-b', 'API kept the newer account').toBe(true);
  expect((await readSsr(page, await page.reload())).view).toMatchObject({
    account: 'demo-b',
    orders: '0',
  });
});

test('keeps a committed pending write with its owner when its response arrives after an account switch', async ({
  page,
  context,
}) => {
  const controller = await context.newPage();
  const keys = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let committed!: (order: SavedOrder) => void;
  const saved = new Promise<SavedOrder>((done) => {
    committed = done;
  });
  let delayed = true;
  let submissions = 0;
  let delivered!: () => void;
  const lateResponse = new Promise<void>((done) => {
    delivered = done;
  });
  await page.route(ordersUrl, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    submissions++;
    keys.add(route.request().headers()['idempotency-key']);
    if (!delayed) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    committed(body.data);
    await gate;
    await route.fulfill({ response });
    delivered();
  });
  try {
    await openFilledOrderForm(page);
    await controller.goto('/');
    await interactWithHydratedDashboard(controller);
    await expect(controller.getByTestId('orders-count')).toHaveText('213');
    await page.getByRole('button', { name: 'Dodaj zlecenie', exact: true }).last().click();
    const order = await saved;
    const pending = await page.evaluate(
      (key) => sessionStorage.getItem(key),
      pendingOrderStorageKey,
    );
    expect(pending).not.toBeNull();
    await controller.getByRole('button', { name: 'Wyloguj' }).click();
    await expect(page.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    await loginInPage(controller, 'b');
    await expect(page.getByTestId('account-login')).toHaveText('demo-b');
    await expect(page.getByTestId('orders-count')).toHaveText('0');
    release();
    await lateResponse;
    await expect(page.getByTestId('orders-count')).toHaveText('0');
    await expect(page.getByTestId('order-form')).toHaveCount(0);
    await expect(page.getByTestId('pending-close')).toHaveCount(0);
    await expect(page.getByText('Dodano zlecenie nr ' + order.id)).toHaveCount(0);
    expect(submissions).toBe(1);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), pendingOrderStorageKey)).toBe(
      pending,
    );
    await controller.getByRole('button', { name: 'Wyloguj' }).click();
    await expect(page.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    await loginInPage(controller, 'a');
    await expect(page.getByTestId('account-login')).toHaveText('demo-a');
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    delayed = false;
    await page.getByTestId('retry-order').click();
    await expect(page.getByTestId('order-form')).toHaveCount(0);
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    expect(submissions).toBe(2);
    expect(keys.size).toBe(1);
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanupCreationKeys([...keys]);
  }
});

test('keeps a committed pending closure with its owner when its response arrives after an account switch', async ({
  page,
  context,
}) => {
  const controller = await context.newPage();
  const creationKeys = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let committed!: (key: string) => void;
  const saved = new Promise<string>((resolve) => (committed = resolve));
  let delivered!: () => void;
  const lateResponse = new Promise<void>((resolve) => (delivered = resolve));
  const storedClosures = () =>
    page.evaluate((key) => sessionStorage.getItem(key), pendingClosuresStorageKey);

  try {
    await openFilledOrderForm(page);
    const order = await createOrderToClose(page, creationKeys);
    await controller.goto('/');
    await interactWithHydratedDashboard(controller);
    await expect(controller.getByTestId('orders-count')).toHaveText('214');
    const closeUrl = ordersUrl + '/' + order.id + '/close';
    const closurePosts: string[] = [];
    page.on('request', (request) => {
      if (request.url() === closeUrl && request.method() === 'POST') {
        closurePosts.push(request.headers()['idempotency-key']);
      }
    });
    await page.route(closeUrl, async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      committed(route.request().headers()['idempotency-key']);
      await gate;
      await route.fulfill({ response });
      delivered();
    });

    await page
      .getByRole('button', { name: 'Zamknij zlecenie nr ' + order.id, exact: true })
      .click();
    const key = await saved;
    expect(key).toMatch(uuidPattern);
    const pending = await storedClosures();
    expect(JSON.parse(pending!)).toEqual([{ orderId: order.id, key, closePrice: 67250.25 }]);

    await controller.getByRole('button', { name: 'Wyloguj' }).click();
    await expect(page.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    await loginInPage(controller, 'b');
    await expect(page.getByTestId('account-login')).toHaveText('demo-b');
    await expect(page.getByTestId('orders-count')).toHaveText('0');
    await expect(page.getByTestId('pending-close')).toHaveCount(0);
    release();
    await lateResponse;
    await finishRendering(page);
    await expect(page.getByTestId('account-login')).toHaveText('demo-b');
    await expect(page.getByTestId('orders-count')).toHaveText('0');
    await expect(page.getByTestId('pending-close')).toHaveCount(0);
    await expect(page.getByText('Zamknięto zlecenie nr ' + order.id)).toHaveCount(0);
    expect(await storedClosures()).toBe(pending);

    await controller.getByRole('button', { name: 'Wyloguj' }).click();
    await expect(page.getByRole('button', { name: 'Zaloguj się' })).toBeEnabled();
    await loginInPage(controller, 'a');
    await expect(page.getByTestId('account-login')).toHaveText('demo-a');
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expect(page.getByTestId('pending-close-operation')).toHaveAttribute(
      'data-order-id',
      String(order.id),
    );
    const lookup = page.waitForResponse(closeUrl + '/operations/' + key);
    await page.getByTestId('resolve-close').click();
    expect((await lookup).status()).toBe(200);
    await expect(page.getByTestId('pending-close')).toHaveCount(0);
    await expect(page.getByText('Zamknięto zlecenie nr ' + order.id)).toBeVisible();
    expect(await storedClosures()).toBeNull();
    expect(closurePosts).toEqual([key]);
  } finally {
    release();
    try {
      await page.unrouteAll({ behavior: 'wait' });
    } finally {
      await cleanupCreationKeys([...creationKeys]);
    }
  }
});
