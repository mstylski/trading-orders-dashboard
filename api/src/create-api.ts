import { NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { RequestHandler } from 'express';
import { AppModule } from './app.module';

export async function createApi(options: NestApplicationOptions = {}) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, options);
  app.set('trust proxy', (process.env['TRUSTED_PROXIES'] ?? 'loopback') || false);
  const privateResponse: RequestHandler = (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  };
  // Includes errors raised by the JSON parser before Nest guards run.
  app.use(['/auth', '/orders'], privateResponse);
  return app;
}
