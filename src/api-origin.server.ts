import { config } from 'dotenv';
import proxyaddr from 'proxy-addr';

// Keep private backend values from the local .env out of the SSR process environment.
const {
  API_ORIGIN: localApiOrigin,
  EDGE_TRUSTED_PROXIES: localTrustedProxies,
  PORT: localPort,
} = config({ path: process.env['DOTENV_CONFIG_PATH'], processEnv: {}, quiet: true }).parsed ?? {};
if (process.env['NODE_ENV'] === 'production' && !process.env['API_ORIGIN'] && !localApiOrigin) {
  throw new Error('Set API_ORIGIN for production SSR.');
}
const url = URL.parse(process.env['API_ORIGIN'] ?? localApiOrigin ?? 'http://127.0.0.1:3000');
if (
  !url ||
  !['http:', 'https:'].includes(url.protocol) ||
  url.username ||
  url.password ||
  url.href !== url.origin + '/'
) {
  throw new Error('API_ORIGIN must be an HTTP(S) origin.');
}
export const apiOrigin = url.origin;
export const edgeTrustedProxies =
  (process.env['EDGE_TRUSTED_PROXIES'] ?? localTrustedProxies) || false;
export const ssrPort = Number((process.env['PORT'] ?? localPort) || 4000);
if (!Number.isSafeInteger(ssrPort) || ssrPort < 1 || ssrPort > 65535)
  throw new Error('Invalid PORT');
try {
  proxyaddr.compile(
    edgeTrustedProxies ? edgeTrustedProxies.split(',').map((entry) => entry.trim()) : [],
  );
} catch {
  throw new Error('Invalid EDGE_TRUSTED_PROXIES');
}
const shutdownSeconds = Number(process.env['SHUTDOWN_TIMEOUT_SECONDS'] ?? 15);
export const shutdownMs = shutdownSeconds * 1000;
if (!Number.isSafeInteger(shutdownSeconds) || shutdownSeconds < 1 || shutdownSeconds > 120)
  throw new Error('Invalid SHUTDOWN_TIMEOUT_SECONDS');
