import 'dotenv/config';
import { APIResponse, BrowserContext, expect, test } from '@playwright/test';
import { argon2id, hash } from 'argon2';
import { fork } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { appOrigin, sessionCookie } from './auth';
import { testDatabaseUrl } from './test-database';

async function within<T>(operation: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function startApi(secret: string) {
  // A separate process and ephemeral port leave the dashboard's test API untouched.
  const child = fork(resolve('api/test/support/api-process.mjs'), [], {
    cwd: resolve('dist/api'),
    env: {
      ...process.env,
      DATABASE_URL: testDatabaseUrl(),
      SESSION_SECRET: secret,
      APP_ORIGINS: appOrigin,
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = new Promise<number | null>((done) => child.once('exit', done));
  const ready = new Promise<string>((done, reject) => {
    child.once('error', () => reject(new Error('Rotation test API failed to start')));
    child.once('exit', () => reject(new Error('Rotation test API exited before listening')));
    child.once('message', (message: unknown) => {
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'ready' &&
        'baseUrl' in message &&
        typeof message.baseUrl === 'string'
      ) {
        done(message.baseUrl);
      } else reject(new Error('Invalid rotation test API startup response'));
    });
  });
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    try {
      if (child.connected) child.send('close');
      const code = await within(exited, 'Rotation test API shutdown timed out');
      expect(code).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await within(exited, 'Rotation test API cleanup timed out');
      }
    }
  };
  try {
    return { baseUrl: await within(ready, 'Rotation test API startup timed out'), stop };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await within(exited, 'Rotation test API cleanup timed out');
    throw error;
  }
}

async function request(operation: Promise<APIResponse>): Promise<APIResponse> {
  try {
    return await operation;
  } catch {
    // Suppress APIRequestContext diagnostics containing cookies, passwords or CSRF.
    throw new Error('Rotation authentication request failed');
  }
}

async function signIn(context: BrowserContext, baseUrl: string, login: string, password: string) {
  const csrf = await request(context.request.get(baseUrl + '/auth/csrf'));
  expect(csrf.status()).toBe(200);
  const token = ((await csrf.json()) as { token: string }).token;
  return request(
    context.request.post(baseUrl + '/auth/login', {
      headers: { Origin: appOrigin, 'X-CSRF-Token': token },
      data: { login, password },
    }),
  );
}

test('rotating secrets rejects the previous session and password and accepts new credentials', async ({
  browser,
}) => {
  const databaseUrl = testDatabaseUrl();
  const pool = new Pool({ connectionString: databaseUrl });
  const context = await browser.newContext();
  const login = 'rotation-' + randomUUID();
  const previousPassword = randomBytes(32).toString('base64url');
  const currentPassword = randomBytes(32).toString('base64url');
  const previousSecret = randomBytes(32).toString('base64url');
  const currentSecret = randomBytes(32).toString('base64url');
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  try {
    const inserted = await pool.query<{ id: number }>(
      'INSERT INTO users (login, password_hash) VALUES ($1, $2) RETURNING id',
      [login, await hash(previousPassword, { type: argon2id })],
    );
    const owner = inserted.rows[0].id;
    api = await startApi(previousSecret);
    expect((await signIn(context, api.baseUrl, login, previousPassword)).status()).toBe(200);
    expect((await request(context.request.get(api.baseUrl + '/orders'))).status()).toBe(200);
    const cookie = (await context.cookies(api.baseUrl)).find(({ name }) => name === sessionCookie);
    expect(Boolean(cookie), 'Previous session cookie exists').toBe(true);
    const previousDigest = createHmac('sha256', previousSecret).update(cookie!.value).digest('hex');
    await api.stop();
    api = undefined;

    // Change the stored hash for the existing owner; never reseed the database.
    const updated = await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [
      await hash(currentPassword, { type: argon2id }),
      owner,
    ]);
    expect(updated.rowCount).toBe(1);
    api = await startApi(currentSecret);
    expect((await request(context.request.get(api.baseUrl + '/auth/me'))).status()).toBe(401);
    expect((await request(context.request.get(api.baseUrl + '/orders'))).status()).toBe(401);
    const oldSession = await pool.query('SELECT 1 FROM sessions WHERE digest = $1', [
      previousDigest,
    ]);
    expect(oldSession.rowCount, 'Secret rotation rejects even a retained old session row').toBe(1);
    expect((await signIn(context, api.baseUrl, login, previousPassword)).status()).toBe(401);
    expect((await signIn(context, api.baseUrl, login, currentPassword)).status()).toBe(200);
    const me = await request(context.request.get(api.baseUrl + '/auth/me'));
    expect(me.status()).toBe(200);
    expect(((await me.json()) as { id: number }).id === owner, 'User identity is preserved').toBe(
      true,
    );
    expect((await request(context.request.get(api.baseUrl + '/orders'))).status()).toBe(200);
  } finally {
    try {
      await api?.stop();
    } finally {
      try {
        await pool.query('DELETE FROM users WHERE login = $1', [login]);
      } finally {
        await Promise.all([context.close(), pool.end()]);
      }
    }
  }
});
