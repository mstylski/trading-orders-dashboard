import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import express from 'express';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { apiOrigin, edgeTrustedProxies, ssrPort } from './api-origin.server';
import { join } from 'node:path';
import { proxyOrdersUpgrade } from './orders-upgrade.server';

const browserDistFolder = join(import.meta.dirname, '../browser');

const app = express();
const angularApp = new AngularNodeAppEngine();

app.set('trust proxy', edgeTrustedProxies);
app.use('/api', (req, res) => {
  const headers: Record<string, string> = {};
  for (const name of [
    'accept',
    'content-type',
    'cookie',
    'origin',
    'idempotency-key',
    'x-csrf-token',
    'x-expected-order-owner',
    'x-expected-session-owner',
  ]) {
    const value = req.get(name);
    if (value !== undefined) headers[name] = value;
  }
  if (req.ip) headers['x-forwarded-for'] = req.ip;
  const send = apiOrigin.startsWith('https:') ? httpsRequest : httpRequest;
  const upstream = send(apiOrigin, { method: req.method, path: req.url, headers }, (response) => {
    res.status(response.statusCode ?? 502);
    for (const name of [
      'content-type',
      'cache-control',
      'set-cookie',
      'x-session-expires-at',
      'date',
      'retry-after',
      'ratelimit',
      'ratelimit-policy',
    ]) {
      const value = response.headers[name];
      if (value !== undefined) res.setHeader(name, value);
    }
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  upstream.setTimeout(10_000, () => upstream.destroy());
  upstream.on('error', () => {
    if (!res.headersSent && !res.destroyed)
      res
        .set('Cache-Control', 'private, no-store')
        .status(502)
        .json({ statusCode: 502, message: 'API unavailable', error: 'Bad Gateway' });
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});

/**
 * Serve static files from /browser
 */
app.use(
  express.static(browserDistFolder, {
    maxAge: '1y',
    index: false,
    redirect: false,
  }),
);

/**
 * Handle all other requests by rendering the Angular application.
 */
app.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  angularApp
    .handle(req)
    .then((response) => (response ? writeResponseToNodeResponse(response, res) : next()))
    .catch(next);
});

/**
 * Start the server if this module is the main entry point, or it is ran via PM2.
 * The server listens on the port defined by the `PORT` environment variable, or defaults to 4000.
 */
if (isMainModule(import.meta.url) || process.env['pm_id']) {
  const server = app.listen(ssrPort, (error) => {
    if (error) {
      throw error;
    }

    console.log(`Node Express server listening on http://localhost:${ssrPort}`);
  });
  server.on('upgrade', proxyOrdersUpgrade);
}

/**
 * Request handler used by the Angular CLI (for dev-server and during build) or Firebase Cloud Functions.
 */
export const reqHandler = createNodeRequestHandler(app);
