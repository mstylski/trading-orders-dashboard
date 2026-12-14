import { defineConfig, env } from 'prisma/config';

// The deployment image deliberately has no developer seed entry point.
export default defineConfig({
  schema: 'api/prisma/schema.prisma',
  migrations: { path: 'api/prisma/migrations' },
  datasource: { url: env('DATABASE_URL') },
});
