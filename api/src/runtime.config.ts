import proxyaddr from 'proxy-addr';
import { authConfig, positiveInteger } from './auth/auth.config';

export function runtimeConfig() {
  authConfig();
  const port = positiveInteger('API_PORT', 3000);
  if (port > 65535) throw new Error('Invalid API_PORT');
  const shutdownMs = positiveInteger('SHUTDOWN_TIMEOUT_SECONDS', 15) * 1000;
  if (shutdownMs > 120_000) throw new Error('Invalid SHUTDOWN_TIMEOUT_SECONDS');
  const trusted = process.env['TRUSTED_PROXIES'] ?? 'loopback';
  try {
    proxyaddr.compile(
      trusted
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    );
  } catch {
    throw new Error('Invalid TRUSTED_PROXIES');
  }
  for (const [name, fallback] of Object.entries({
    LOGIN_MAX_ATTEMPTS: 10,
    LOGIN_MAX_ATTEMPTS_PER_IP: 50,
    LOGIN_WINDOW_SECONDS: 900,
    ORDERS_WS_MAX_MESSAGE_BYTES: 4096,
    ORDERS_WS_MAX_ATTEMPTS: 30,
    ORDERS_WS_ATTEMPT_WINDOW_SECONDS: 60,
    ORDERS_WS_MAX_CONNECTIONS_PER_SESSION: 20,
    ORDERS_WS_SESSION_CHECK_SECONDS: 15,
  })) {
    if (positiveInteger(name, fallback) > 2_147_483) throw new Error('Invalid ' + name);
  }
  return { port, shutdownMs, trusted };
}
