const confirmation = 'replace-development-snapshot';
const hosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const databases = new Set(['/trading_orders_prisma_dev', '/trading_orders_test']);
const queryKeys = new Set(['sslmode', 'application_name']);

/** Check the destination before constructing a database client or hashing passwords. */
export function assertDevelopmentSeed(env: NodeJS.ProcessEnv): string {
  const message =
    'Destructive seed refused. Set ALLOW_DESTRUCTIVE_SEED=replace-development-snapshot and use only trading_orders_prisma_dev or trading_orders_test on localhost, 127.0.0.1 or ::1. Production and connection query overrides are forbidden.';
  const url = URL.parse(env['DATABASE_URL'] ?? '');
  if (
    env['ALLOW_DESTRUCTIVE_SEED'] !== confirmation ||
    env['NODE_ENV'] === 'production' ||
    !url ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !hosts.has(url.hostname) ||
    !databases.has(url.pathname) ||
    url.hash ||
    [...url.searchParams.keys()].some((key) => !queryKeys.has(key))
  ) {
    throw new Error(message);
  }
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw new Error(message);
  }
  return url.href;
}
