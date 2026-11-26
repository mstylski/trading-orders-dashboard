import { APIRequestContext, APIResponse, expect, test as base } from '@playwright/test';

export const appOrigin = 'http://localhost:4000';
export const sessionCookie = 'trading.sid';

async function authRequest(action: string, request: Promise<APIResponse>) {
  try {
    return await request;
  } catch {
    // APIRequestContext can include Cookie, Set-Cookie and CSRF headers in a failure log.
    throw new Error('Authentication request failed: ' + action);
  }
}

export async function writeHeaders(request: APIRequestContext) {
  const response = await authRequest('csrf', request.get(appOrigin + '/api/auth/csrf'));
  expect(response.status()).toBe(200);
  return { Origin: appOrigin, 'X-CSRF-Token': (await response.json()).token as string };
}

export async function login(request: APIRequestContext, account: 'a' | 'b' = 'a') {
  const response = await authRequest(
    'login',
    request.post(appOrigin + '/api/auth/login', {
      headers: await writeHeaders(request),
      data: {
        login: 'demo-' + account,
        password: process.env['DEMO_' + account.toUpperCase() + '_PASSWORD'],
      },
    }),
  );
  expect(response.status()).toBe(200);
}

export async function logout(request: APIRequestContext) {
  if ((await authRequest('me', request.get(appOrigin + '/api/auth/me'))).status() === 200) {
    const response = await authRequest(
      'logout',
      request.post(appOrigin + '/api/auth/logout', { headers: await writeHeaders(request) }),
    );
    expect(response.status()).toBe(204);
  }
}

export const test = base.extend({
  page: async ({ page }, use) => {
    await login(page.request);
    try {
      await use(page);
    } finally {
      await logout(page.request);
    }
  },
  request: async ({ playwright }, use) => {
    const bootstrap = await playwright.request.newContext();
    try {
      await login(bootstrap);
      const client = await playwright.request.newContext({
        extraHTTPHeaders: await writeHeaders(bootstrap),
        storageState: await bootstrap.storageState(),
      });
      try {
        await use(client);
      } finally {
        await client.dispose();
      }
    } finally {
      await logout(bootstrap);
      await bootstrap.dispose();
    }
  },
});
