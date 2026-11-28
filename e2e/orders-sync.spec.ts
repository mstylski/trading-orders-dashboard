import 'dotenv/config';
import { APIRequestContext, expect, Page, WebSocketRoute } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { appOrigin, login, logout, test, writeHeaders } from './auth';
import { testDatabaseUrl } from './test-database';

const ordersUrl = appOrigin + '/api/orders';
const openOrdersUrl = ordersUrl + '?status=open';
const socketPath = /\/api\/orders-socket\/?\?/;
interface Order {
  id: number;
  symbol: string;
}

async function cleanup(keys: string[]) {
  const pool = new Pool({ connectionString: testDatabaseUrl() });
  try {
    await pool.query(
      `DELETE FROM public.orders WHERE id IN (
        SELECT order_id FROM public.order_creations WHERE key = ANY($1::uuid[])
      )`,
      [keys],
    );
  } finally {
    await pool.end();
  }
}

async function create(request: APIRequestContext, keys: string[]) {
  const key = randomUUID();
  keys.push(key);
  const response = await request.post(ordersUrl, {
    headers: { ...(await writeHeaders(request)), 'Idempotency-Key': key },
    data: { symbol: 'BTCUSD', side: 'BUY', size: 0.125, openPrice: 67250.25 },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { data: Order }).data;
}

async function close(request: APIRequestContext, id: number) {
  const response = await request.post(`${ordersUrl}/${id}/close`, {
    headers: { ...(await writeHeaders(request)), 'Idempotency-Key': randomUUID() },
    data: { closePrice: 68000.25 },
  });
  expect(response.status()).toBe(201);
}

async function ready(page: Page) {
  const synchronized = page.waitForResponse(openOrdersUrl);
  await page.goto('/');
  await expect(page.getByTestId('orders-connection-status')).toHaveAttribute(
    'data-status',
    'connected',
  );
  expect((await synchronized).status()).toBe(200);
}

async function matchesDatabase(page: Page, request: APIRequestContext) {
  const response = await request.get(openOrdersUrl);
  expect(response.status()).toBe(200);
  const { data } = (await response.json()) as { data: Order[] };
  await expect(page.getByTestId('orders-count')).toHaveText(String(data.length));
  await expect(page.getByTestId('groups-count')).toHaveText(
    new Set(data.map(({ symbol }) => symbol)).size + ' symboli',
  );
}

async function observeChannel(page: Page, drop: () => boolean = () => false) {
  const events: unknown[] = [];
  const connections: { browser: WebSocketRoute; server: WebSocketRoute }[] = [];
  await page.routeWebSocket(socketPath, (browser) => {
    const server = browser.connectToServer();
    connections.push({ browser, server });
    server.onMessage((message) => {
      const frame = message.toString();
      if (frame.startsWith('42/orders,') && frame.includes('"orders.changed"')) {
        events.push(JSON.parse(frame.slice(frame.indexOf('[')))[1]);
        if (drop()) return;
      }
      browser.send(message);
    });
  });
  return { events, connections };
}

test('two tabs sharing a session synchronize creations and closures through the real gateway', async ({
  page,
  context,
}) => {
  const follower = await context.newPage();
  const keys: string[] = [];
  const channel = await observeChannel(follower);
  try {
    await Promise.all([ready(page), ready(follower)]);
    const order = await create(page.request, keys);
    await expect(follower.getByTestId('orders-count')).toHaveText('214');
    await matchesDatabase(follower, page.request);
    await close(page.request, order.id);
    await expect(follower.getByTestId('orders-count')).toHaveText('213');
    await matchesDatabase(follower, page.request);
    await expect.poll(() => channel.events.length).toBe(2);
    for (const payload of channel.events) {
      expect(payload).toEqual({
        schemaVersion: 1,
        eventId: expect.stringMatching(
          /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i,
        ),
        occurredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      });
    }
    expect(channel.connections).toHaveLength(1);
  } finally {
    await follower.close();
    await cleanup(keys);
  }
});

for (const account of ['a', 'b'] as const) {
  test(`independent browser context for demo-${account} receives only its own order changes`, async ({
    page,
    browser,
  }) => {
    const independent = await browser.newContext({ baseURL: appOrigin });
    const keys: string[] = [];
    try {
      await login(independent.request, account);
      const follower = await independent.newPage();
      const ownerChannel = await observeChannel(page);
      const followerChannel = await observeChannel(follower);
      await Promise.all([ready(page), ready(follower)]);
      const order = await create(page.request, keys);
      await expect(page.getByTestId('orders-count')).toHaveText('214');
      await expect.poll(() => ownerChannel.events.length).toBe(1);
      if (account === 'a') {
        await expect(follower.getByTestId('orders-count')).toHaveText('214');
        await expect.poll(() => followerChannel.events.length).toBe(1);
      } else {
        await expect(follower.getByTestId('orders-count')).toHaveText('0');
        expect(followerChannel.events).toEqual([]);
      }
      await close(page.request, order.id);
      await expect(page.getByTestId('orders-count')).toHaveText('213');
      await matchesDatabase(follower, independent.request);
      expect(followerChannel.events).toHaveLength(account === 'a' ? 2 : 0);
    } finally {
      await logout(independent.request);
      await independent.close();
      await cleanup(keys);
    }
  });
}

test('transport loss keeps HTTP available and reconnect synchronizes changes missed while offline', async ({
  page,
}) => {
  const keys: string[] = [];
  let offline = false;
  let current: WebSocketRoute | undefined;
  let connections = 0;
  await page.routeWebSocket(socketPath, async (browser) => {
    if (offline) return browser.close({ code: 1012, reason: 'Test transport outage' });
    browser.connectToServer();
    current = browser;
    connections++;
  });
  try {
    await ready(page);
    offline = true;
    await current!.close({ code: 1012, reason: 'Test transport outage' });
    await expect(page.getByTestId('orders-connection-status')).toHaveAttribute(
      'data-status',
      'reconnecting',
    );
    await expect(page.getByTestId('account-login')).toHaveText('demo-a');
    const order = await create(page.request, keys);
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    offline = false;
    await expect(page.getByTestId('orders-connection-status')).toHaveAttribute(
      'data-status',
      'connected',
    );
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    expect(connections).toBe(2);
    await close(page.request, order.id);
    await matchesDatabase(page, page.request);
  } finally {
    await cleanup(keys);
  }
});

test('returning to an active tab repairs a dropped notification without reconnecting', async ({
  page,
}) => {
  const keys: string[] = [];
  const channel = await observeChannel(page, () => true);
  try {
    await ready(page);
    await create(page.request, keys);
    await expect.poll(() => channel.events.length).toBe(1);
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expect(page.getByTestId('orders-connection-status')).toHaveAttribute(
      'data-status',
      'connected',
    );
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('focus'));
    });
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    await matchesDatabase(page, page.request);
    expect(channel.connections).toHaveLength(1);
  } finally {
    await cleanup(keys);
  }
});

test('periodic synchronization repairs a missed event while the connection stays active', async ({
  page,
}) => {
  test.setTimeout(85_000);
  const keys: string[] = [];
  const channel = await observeChannel(page, () => true);
  try {
    await ready(page);
    await create(page.request, keys);
    await expect.poll(() => channel.events.length).toBe(1);
    await expect(page.getByTestId('orders-count')).toHaveText('213');
    await expect(page.getByTestId('orders-count')).toHaveText('214', { timeout: 70_000 });
    await expect(page.getByTestId('orders-connection-status')).toHaveAttribute(
      'data-status',
      'connected',
    );
    expect(channel.connections).toHaveLength(1);
    await matchesDatabase(page, page.request);
  } finally {
    await cleanup(keys);
  }
});

test('logout closes the old channel and an account change subscribes only to the new owner', async ({
  page,
  context,
  browser,
}) => {
  const follower = await context.newPage();
  const independent = await browser.newContext({ baseURL: appOrigin });
  const keys: string[] = [];
  const channel = await observeChannel(follower);
  try {
    await login(independent.request, 'a');
    await Promise.all([ready(page), ready(follower)]);
    await page.getByRole('button', { name: 'Wyloguj', exact: true }).click();
    await expect(follower.getByTestId('orders-connection-status')).toHaveCount(0);
    await expect(follower.getByTestId('orders-count')).toHaveCount(0);
    await page.getByLabel('Login', { exact: true }).fill('demo-b');
    const password = process.env['DEMO_B_PASSWORD'];
    if (!password) throw new Error('Set the demo password for the E2E account.');
    await page.getByLabel('Hasło', { exact: true }).evaluate((field, value) => {
      (field as HTMLInputElement).value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }, password);
    await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
    await expect(follower.getByTestId('account-login')).toHaveText('demo-b');
    await expect(follower.getByTestId('orders-connection-status')).toHaveAttribute(
      'data-status',
      'connected',
    );
    await expect(follower.getByTestId('orders-count')).toHaveText('0');
    const oldOwnerOrder = await create(independent.request, keys);
    await close(independent.request, oldOwnerOrder.id);
    const newOwnerOrder = await create(page.request, keys);
    await expect(follower.getByTestId('orders-count')).toHaveText('1');
    await matchesDatabase(follower, page.request);
    await expect.poll(() => channel.events.length).toBe(1);
    expect(channel.connections).toHaveLength(2);
    await close(page.request, newOwnerOrder.id);
    await expect(follower.getByTestId('orders-count')).toHaveText('0');
  } finally {
    await logout(independent.request);
    await independent.close();
    await follower.close();
    await cleanup(keys);
  }
});

test('notification refresh does not confirm an uncertain POST before its HTTP response', async ({
  page,
}) => {
  const keys: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  let committed!: () => void;
  const saved = new Promise<void>((done) => (committed = done));
  await page.routeWebSocket('wss://webquotes.geeksoft.pl/websocket/quotes', (socket) => {
    socket.onMessage((message) => {
      const subscription = JSON.parse(message.toString()) as { p: string; d: string[] };
      if (subscription.p !== '/subscribe/addlist') return;
      socket.send(JSON.stringify({ p: '/subscribe/addlist', i: 1 }));
      socket.send(
        JSON.stringify({
          p: '/quotes/subscribed',
          d: subscription.d.map((s) => ({ s, b: 67250.25, a: 67251.25, t: Date.now() / 1000 })),
        }),
      );
    });
  });
  await page.route(ordersUrl, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    keys.push(route.request().headers()['idempotency-key']);
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    committed();
    await gate;
    await route.fulfill({ response });
  });
  try {
    await ready(page);
    await page.getByTestId('add-order').click();
    await page.getByLabel('Symbol', { exact: true }).selectOption('BTCUSD');
    await page.getByLabel('Strona', { exact: true }).selectOption('SELL');
    await page.getByLabel('Wolumen', { exact: true }).fill('0,125');
    await page
      .getByTestId('order-form')
      .getByRole('button', { name: 'Dodaj zlecenie', exact: true })
      .click();
    await saved;
    await expect(page.getByTestId('orders-count')).toHaveText('214');
    await expect(page.getByTestId('order-form')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Zapisywanie…', exact: true })).toBeDisabled();
    const pending = await page.evaluate(() =>
      Object.keys(sessionStorage)
        .filter((key) => key.startsWith('trading-orders.pending-order.v2.'))
        .map((key) => sessionStorage.getItem(key)),
    );
    expect(pending).toHaveLength(1);
    expect(JSON.parse(pending[0]!).key).toBe(keys[0]);
    await expect(page.locator('.notification-message')).toHaveCount(0);
    release();
    await expect(page.getByTestId('order-form')).toHaveCount(0);
    await expect(page.locator('.notification-message')).toContainText('Dodano zlecenie nr');
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
    await cleanup(keys);
  }
});
