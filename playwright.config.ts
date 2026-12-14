import { defineConfig, devices } from '@playwright/test';
import { testDatabaseUrl } from './e2e/test-database';

const databaseUrl = testDatabaseUrl();
const apiPort = process.env['E2E_API_PORT'] ?? '3100';
const apiOrigin = 'http://127.0.0.1:' + apiPort;
const containerStack = process.env['E2E_CONTAINER'] === '1';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:4000',
    trace: 'off',
    screenshot: 'only-on-failure',
    serviceWorkers: 'block',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: containerStack
    ? []
    : [
        {
          name: 'NestJS',
          command: 'node dist/api/main.js',
          url: apiOrigin + '/contract-types',
          env: {
            API_PORT: apiPort,
            DATABASE_URL: databaseUrl,
            APP_ORIGINS: 'http://localhost:4000',
            LOGIN_MAX_ATTEMPTS: '100',
            LOGIN_MAX_ATTEMPTS_PER_IP: '200',
            ORDERS_WS_MAX_ATTEMPTS: '500',
          },
          reuseExistingServer: false,
          timeout: 30_000,
        },
        {
          name: 'Angular SSR',
          command: 'node dist/trading-orders-dashboard/server/server.mjs',
          url: 'http://localhost:4000',
          env: { PORT: '4000', API_ORIGIN: apiOrigin },
          reuseExistingServer: false,
          timeout: 60_000,
        },
      ],
});
