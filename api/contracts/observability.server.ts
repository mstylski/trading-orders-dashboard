import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

export function requestId(value: unknown): string {
  return typeof value === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)
    ? value
    : randomUUID();
}

// Only explicitly selected scalar fields reach stdout. Never pass errors, HTTP
// headers, URLs, credentials, operation keys or business payloads to this API.
export function eventLog(
  service: string,
  level: string,
  event: string,
  fields: Record<string, string | number | boolean> = {},
): void {
  process.stdout.write(
    JSON.stringify({ timestamp: new Date().toISOString(), level, service, event, ...fields }) +
      '\n',
  );
}

export function httpLogging(service: string): RequestHandler {
  return (req, res, next) => {
    const id = requestId(req.get('X-Request-ID'));
    req.headers['x-request-id'] = id;
    res.setHeader('X-Request-ID', id);
    const start = performance.now();
    let logged = false;
    const finish = () => {
      if (logged) return;
      logged = true;
      const route = req.route as { path?: unknown } | undefined;
      eventLog(service, 'info', 'http', {
        requestId: id,
        method: /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(req.method)
          ? req.method
          : 'OTHER',
        // Express route templates contain :key, never the incoming key itself.
        route:
          typeof route?.path === 'string'
            ? route.path
            : typeof res.locals['routePattern'] === 'string'
              ? res.locals['routePattern']
              : 'unmatched',
        status: res.writableFinished ? res.statusCode : 499,
        durationMs: Math.round(performance.now() - start),
      });
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  };
}
