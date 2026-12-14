import { NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { RequestHandler } from 'express';
import { AppModule } from './app.module';
import { runtimeConfig } from './runtime.config';
import { JsonLogger } from './json.logger';
import { httpLogging } from '../contracts/observability.server';

export async function createApi(options: NestApplicationOptions = {}) {
  const config = runtimeConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new JsonLogger(),
    ...options,
  });
  app.set(
    'trust proxy',
    config.trusted
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  app.use(httpLogging('api'));
  const privateResponse: RequestHandler = (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  };
  // Includes errors raised by the JSON parser before Nest guards run.
  app.use(['/auth', '/orders'], privateResponse);
  return app;
}
