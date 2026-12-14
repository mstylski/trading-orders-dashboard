import 'reflect-metadata';
import { runtimeConfig } from './src/runtime.config';
import { eventLog } from './contracts/observability.server';

async function bootstrap(): Promise<void> {
  const config = runtimeConfig();
  const [{ createApi }, { PrismaService }, { OrdersGateway }] = await Promise.all([
    import('./src/create-api.js'),
    import('./src/prisma/prisma.service.js'),
    import('./src/orders/orders.gateway.js'),
  ]);
  const app = await createApi({ abortOnError: false });
  try {
    await app.get(PrismaService).client.$queryRaw`SELECT 1`;
    await app.listen(config.port, '0.0.0.0');
  } catch {
    await app.close();
    throw new Error('Database or listener unavailable');
  }
  eventLog('api', 'info', 'started');
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    eventLog('api', 'info', 'stopping');
    const deadline = setTimeout(() => process.exit(1), config.shutdownMs);
    app.get(OrdersGateway).onModuleDestroy();
    // Close the listener first and drain HTTP before disconnecting Prisma.
    app.getHttpServer().close(() => {
      void app
        .close()
        .then(() => {
          clearTimeout(deadline);
          eventLog('api', 'info', 'stopped');
        })
        .catch(() => process.exit(1));
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void bootstrap().catch((error: unknown) => {
  // Configuration validators only expose fixed names, never supplied values.
  const message =
    error instanceof Error &&
    /^(Invalid |Set |APP_ORIGINS |Use a single|DATABASE_URL )/.test(error.message)
      ? error.message
      : 'API startup failed';
  eventLog('api', 'error', 'startup_failed', { message });
  process.exitCode = 1;
});
