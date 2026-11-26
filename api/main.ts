import 'reflect-metadata';
import { createApi } from './src/create-api';

async function bootstrap(): Promise<void> {
  const app = await createApi({ abortOnError: false });
  app.enableShutdownHooks();
  await app.listen(Number(process.env['API_PORT'] ?? 3000));
}

void bootstrap().catch(() => {
  console.error('API startup failed.');
  process.exitCode = 1;
});
