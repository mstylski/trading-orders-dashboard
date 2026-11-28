import 'dotenv/config';
import { expect, Page } from '@playwright/test';
import { appOrigin, test } from './auth';

const meUrl = appOrigin + '/api/auth/me';
const logoutUrl = appOrigin + '/api/auth/logout';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function openDraft(page: Page): Promise<void> {
  const synchronized = page.waitForResponse(appOrigin + '/api/orders?status=open');
  await page.goto('/');
  await expect(page.getByTestId('orders-connection-status')).toHaveAttribute(
    'data-status',
    'connected',
  );
  expect((await synchronized).status()).toBe(200);
  await expect(page.getByTestId('account-login')).toHaveText('demo-a');
  await expect(async () => {
    await page.getByTestId('add-order').click();
    await expect(page.getByTestId('order-form')).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await page.getByLabel('Symbol', { exact: true }).selectOption('BTCUSD');
  await page.getByLabel('Strona', { exact: true }).selectOption('SELL');
  await page.getByLabel('Wolumen', { exact: true }).fill('0,125');
}

async function finishRendering(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

test('logout remains clickable during focus verification and wins over its delayed response', async ({
  page,
}) => {
  await openDraft(page);
  const logoutButton = await page
    .getByRole('button', { name: 'Wyloguj', exact: true })
    .elementHandle();
  const form = await page.getByTestId('order-form').elementHandle();
  expect(logoutButton).not.toBeNull();
  expect(form).not.toBeNull();
  const verificationStarted = deferred();
  const releaseVerification = deferred();
  const verificationFinished = deferred();
  await page.route(meUrl, async (route) => {
    try {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      verificationStarted.resolve();
      await releaseVerification.promise;
      await route.fulfill({ response });
    } finally {
      verificationFinished.resolve();
    }
  });

  try {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await verificationStarted.promise;
    await finishRendering(page);
    // Re-resolving a locator could hide the original button being destroyed and rebuilt.
    expect(await logoutButton!.evaluate((button) => button.isConnected)).toBe(true);
    expect(await form!.evaluate((element) => element.isConnected)).toBe(true);
    const loggedOut = page.waitForResponse(
      (response) => response.url() === logoutUrl && response.request().method() === 'POST',
    );
    await logoutButton!.click();
    expect((await loggedOut).status()).toBe(204);
    await expect(page.getByRole('button', { name: 'Zaloguj się', exact: true })).toBeEnabled();

    releaseVerification.resolve();
    await verificationFinished.promise;
    await finishRendering(page);
    await expect(page.getByTestId('account-login')).toHaveCount(0);
    await expect(page.getByTestId('orders-count')).toHaveCount(0);
    await expect(page.getByTestId('order-form')).toHaveCount(0);
    expect((await page.request.get(meUrl)).status()).toBe(401);
  } finally {
    releaseVerification.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('a same-account focus check keeps the dashboard draft and synchronizes open orders', async ({
  page,
}) => {
  await openDraft(page);
  const form = await page.getByTestId('order-form').elementHandle();
  const logoutButton = await page
    .getByRole('button', { name: 'Wyloguj', exact: true })
    .elementHandle();
  expect(form).not.toBeNull();
  expect(logoutButton).not.toBeNull();
  const orderReads: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/orders') {
      orderReads.push(request.url());
    }
  });
  const verificationStarted = deferred();
  const releaseVerification = deferred();
  await page.route(meUrl, async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    verificationStarted.resolve();
    await releaseVerification.promise;
    await route.fulfill({ response });
  });

  try {
    const verified = page.waitForResponse(meUrl);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await verificationStarted.promise;
    releaseVerification.resolve();
    expect((await verified).status()).toBe(200);
    await finishRendering(page);
    expect(await form!.evaluate((element) => element.isConnected)).toBe(true);
    expect(await logoutButton!.evaluate((button) => button.isConnected)).toBe(true);
    await expect(page.getByLabel('Symbol', { exact: true })).toHaveValue('BTCUSD');
    await expect(page.getByLabel('Strona', { exact: true })).toHaveValue('SELL');
    await expect(page.getByLabel('Wolumen', { exact: true })).toHaveValue('0,125');
    await expect.poll(() => orderReads).toEqual([appOrigin + '/api/orders?status=open']);
    const loggedOut = page.waitForResponse(
      (response) => response.url() === logoutUrl && response.request().method() === 'POST',
    );
    await logoutButton!.click();
    expect((await loggedOut).status()).toBe(204);
    await expect(page.getByRole('button', { name: 'Zaloguj się', exact: true })).toBeEnabled();
    expect((await page.request.get(meUrl)).status()).toBe(401);
  } finally {
    releaseVerification.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('separate tab-resume events complete one session check without canceling it', async ({
  page,
}) => {
  await openDraft(page);
  const form = await page.getByTestId('order-form').elementHandle();
  expect(form).not.toBeNull();
  let checks = 0;
  let failedChecks = 0;
  page.on('request', (request) => {
    if (request.url() === meUrl) checks++;
  });
  page.on('requestfailed', (request) => {
    if (request.url() === meUrl) failedChecks++;
  });
  const verificationStarted = deferred();
  const releaseVerification = deferred();
  await page.route(meUrl, async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    verificationStarted.resolve();
    await releaseVerification.promise;
    await route.fulfill({ response });
  });

  try {
    const verified = page.waitForResponse(meUrl);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await verificationStarted.promise;
    // Browser resume events arrive in separate tasks, beyond a microtask debounce.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
    );
    await finishRendering(page);
    expect(checks).toBe(1);
    expect(failedChecks).toBe(0);

    releaseVerification.resolve();
    const response = await verified;
    expect(response.status()).toBe(200);
    await response.finished();
    await finishRendering(page);
    expect(checks).toBe(1);
    expect(failedChecks).toBe(0);
    expect(await form!.evaluate((element) => element.isConnected)).toBe(true);
    await expect(page.getByTestId('account-login')).toHaveText('demo-a');
    await expect(page.getByLabel('Wolumen', { exact: true })).toHaveValue('0,125');

    // A late companion focus event belongs to the same return, even after HTTP completes.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await finishRendering(page);
    expect(checks).toBe(1);
    expect(failedChecks).toBe(0);

    // A genuine later return still checks the session.
    await page.unroute(meUrl);
    const nextVerification = page.waitForResponse(meUrl);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect((await nextVerification).status()).toBe(200);
    await finishRendering(page);
    expect(checks).toBe(2);
    expect(failedChecks).toBe(0);
  } finally {
    releaseVerification.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
