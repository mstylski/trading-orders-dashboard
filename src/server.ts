import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import express, { type ErrorRequestHandler } from 'express';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { apiOrigin, edgeTrustedProxies, ssrPort, shutdownMs } from './api-origin.server';
import { eventLog, httpLogging } from '../api/contracts/observability.server';
import { join } from 'node:path';
import { proxyOrdersUpgrade } from './orders-upgrade.server';
import proxyaddr from 'proxy-addr';

const browserDistFolder = join(import.meta.dirname, '../browser');

const app = express();
const angularApp = new AngularNodeAppEngine({
  trustProxyHeaders: ['x-forwarded-proto', 'x-forwarded-host'],
});
const trustEdge = proxyaddr.compile(
  edgeTrustedProxies ? edgeTrustedProxies.split(',').map((entry) => entry.trim()) : [],
);

app.set('trust proxy', edgeTrustedProxies);
app.use((req, _res, next) => {
  delete req.headers['forwarded'];
  // Angular interprets proxy headers independently of Express; apply the same
  // peer boundary before its URL construction, including direct SSR requests.
  if (!trustEdge(req.socket.remoteAddress ?? '', 0)) {
    delete req.headers['x-forwarded-proto'];
    delete req.headers['x-forwarded-host'];
    delete req.headers['x-forwarded-for'];
  }
  next();
});
app.use(httpLogging('ssr'));
let stopping = false;
app.get('/health/live', (_req, res) => {
  res.json({ status: 'ok' });
});
app.get('/health/ready', async (_req, res) => {
  try {
    if (stopping) throw new Error();
    const response = await fetch(apiOrigin + '/health/ready', {
      signal: AbortSignal.timeout(3000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error();
    res.json({ status: 'ok' });
  } catch {
    eventLog('ssr', 'warn', 'readiness_failed');
    res.status(503).json({ status: 'unavailable' });
  }
});
app.use('/api', (req, res) => {
  res.locals['routePattern'] = '/api/*';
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
    'x-request-id',
  ]) {
    const value = req.get(name);
    if (value !== undefined) headers[name] = value;
  }
  if (req.ip) headers['x-forwarded-for'] = req.ip;
  headers['x-forwarded-proto'] = req.protocol;
  headers['x-forwarded-host'] = req.hostname;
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
      'x-request-id',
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
  (_req, res, next) => {
    res.locals['routePattern'] = '/static/*';
    next();
  },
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
  res.locals['routePattern'] = '/**';
  res.set('Cache-Control', 'private, no-store');
  angularApp
    .handle(req)
    .then((response) => (response ? writeResponseToNodeResponse(response, res) : next()))
    .catch(next);
});
const renderError: ErrorRequestHandler = (_error, _req, res, _next) => {
  void _next; // Express identifies error middleware by its four-argument arity.
  eventLog('ssr', 'error', 'request_failed');
  if (res.headersSent) res.destroy();
  else res.status(503).json({ status: 'unavailable' });
};
app.use(renderError);

/**
 * Start the server if this module is the main entry point, or it is ran via PM2.
 * The server listens on the port defined by the `PORT` environment variable, or defaults to 4000.
 */
if (isMainModule(import.meta.url) || process.env['pm_id']) {
  const server = app.listen(ssrPort, (error) => {
    if (error) {
      eventLog('ssr', 'error', 'startup_failed');
      process.exitCode = 1;
      return;
    }

    eventLog('ssr', 'info', 'started');
  });
  const upgrades = new Set<import('node:stream').Duplex>();
  server.on('upgrade', (req, socket, head) => {
    upgrades.add(socket);
    socket.once('close', () => upgrades.delete(socket));
    proxyOrdersUpgrade(req, socket, head);
  });
  const sockets = new Set<import('node:net').Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    eventLog('ssr', 'info', 'stopping');
    const deadline = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
      process.exit(1);
    }, shutdownMs);
    server.close(() => {
      clearTimeout(deadline);
      eventLog('ssr', 'info', 'stopped');
    });
    // Existing direct-development WebSocket tunnels must not hold shutdown open.
    for (const socket of upgrades) socket.destroy();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

/**
 * Request handler used by the Angular CLI (for dev-server and during build) or Firebase Cloud Functions.
 */
export const reqHandler = createNodeRequestHandler(app);
