import { config } from 'dotenv';

// Keep private backend values from the local .env out of the SSR process environment.
const {
  API_ORIGIN: localApiOrigin,
  EDGE_TRUSTED_PROXIES: localTrustedProxies,
  PORT: localPort,
} = config({ path: process.env['DOTENV_CONFIG_PATH'], processEnv: {}, quiet: true }).parsed ?? {};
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
export const ssrPort = (process.env['PORT'] ?? localPort) || 4000;
