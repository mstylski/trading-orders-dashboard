import assert from 'node:assert/strict';
import process from 'node:process';

export const origin = 'http://localhost:4000';
export const fetchApi = (url, options = {}) =>
  globalThis.fetch(url, { signal: globalThis.AbortSignal.timeout(5000), ...options });

export async function signIn(baseUrl, account = 'a') {
  const csrf = await fetchApi(baseUrl + '/auth/csrf');
  assert.equal(csrf.status, 200);
  const anonymous = csrf.headers.getSetCookie()[0].split(';')[0];
  const anonymousToken = (await csrf.json()).token;
  const login = await fetchApi(baseUrl + '/auth/login', {
    method: 'POST',
    headers: {
      origin,
      cookie: anonymous,
      'x-csrf-token': anonymousToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      login: 'demo-' + account,
      password: process.env['DEMO_' + account.toUpperCase() + '_PASSWORD'],
    }),
  });
  assert.equal(login.status, 200);
  const issued = login.headers.getSetCookie()[0];
  const expiresAt = Number(login.headers.get('X-Session-Expires-At'));
  assert.equal(Date.parse(issued.match(/Expires=([^;]+)/i)[1]), expiresAt);
  const cookie = issued.split(';')[0];
  assert(cookie !== anonymous, 'Login must rotate the session identifier');
  const user = await login.json();
  const renewed = await fetchApi(baseUrl + '/auth/csrf', { headers: { cookie } });
  const token = (await renewed.json()).token;
  assert(token !== anonymousToken, 'The CSRF token must also rotate');
  const headers = { cookie, origin, 'x-csrf-token': token };
  return { user, anonymous, headers, expiresAt };
}
