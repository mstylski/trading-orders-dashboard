import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/client';

// Shared by the API, seed and verify. Bound pool/handshake waits and cancel SQL
// on PostgreSQL (including lock waits), below Angular's 5-second HTTP timeout.
export const DATABASE_TIMEOUTS = {
  connectionTimeoutMillis: 1_000,
  statement_timeout: 2_000,
} as const;

export function createPrismaClient(connectionString = process.env['DATABASE_URL']) {
  if (!connectionString) throw new Error('Set DATABASE_URL in the local, ignored .env file.');
  const url = URL.parse(connectionString);
  if (
    !url ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !(url.hostname || url.searchParams.get('host')) ||
    url.pathname.length <= 1 ||
    url.hash
  ) {
    throw new Error('DATABASE_URL must be a PostgreSQL URL with a host and database name.');
  }
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    decodeURIComponent(url.pathname);
  } catch {
    throw new Error('DATABASE_URL contains invalid URL encoding.');
  }
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      ...DATABASE_TIMEOUTS,
      // The adapter sends UTC date fields without an offset. Set the session
      // timezone on every physical connection before the pool hands it out.
      async onConnect(client) {
        await client.query("SET TIME ZONE 'UTC'");
      },
    }),
  });
}
