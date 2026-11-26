import type { HttpResponse } from '@angular/common/http';

export interface User {
  id: number;
  login: string;
}

export interface Session {
  user: User;
  remainingMs: number;
}

export const options = { transferCache: false, timeout: 5000 } as const;
export const base = '/api/auth/';
// The session and its private SSR snapshot must be discarded together on a context change.
export const privateOrdersStateName = 'open-orders';

export function readSession(response: HttpResponse<User>): Session {
  const user = response.body;
  const expiresAt = Number(response.headers.get('X-Session-Expires-At'));
  if (
    !user ||
    !Number.isSafeInteger(user.id) ||
    typeof user.login !== 'string' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  ) {
    throw new Error('Invalid session response');
  }
  // Use the server clock. A changed browser wall clock must not extend the session or hide a valid one.
  const serverTime = Date.parse(response.headers.get('Date') ?? '');
  if (!Number.isFinite(serverTime)) throw new Error('Invalid server time');
  return {
    user: { id: user.id, login: user.login },
    remainingMs: Math.max(0, expiresAt - serverTime),
  };
}
