import { FetchBackend, HttpBackend, HttpRequest } from '@angular/common/http';
import {
  ApplicationConfig,
  inject,
  Injectable,
  mergeApplicationConfig,
  REQUEST,
} from '@angular/core';
import { parseCookie } from 'cookie';
import { SESSION_COOKIE_NAME } from '../../api/contracts/session-cookie';
import { apiOrigin } from '../api-origin.server';
import { requestId } from '../../api/contracts/observability.server';
import { provideServerRendering, withRoutes } from '@angular/ssr';
import { appConfig } from './app.config';
import { serverRoutes } from './app.routes.server';

// Resolve the transport URL after Angular's transfer-cache interceptor has keyed
// public requests by their browser-visible /api path.
@Injectable()
class ServerApiBackend extends FetchBackend {
  private readonly documentRequest = inject(REQUEST);
  private readonly documentOrigin = new URL(this.documentRequest?.url ?? 'http://localhost').origin;

  override handle(req: HttpRequest<unknown>) {
    const url = new URL(req.url, this.documentOrigin);
    if (url.origin !== this.documentOrigin || !url.pathname.startsWith('/api/')) {
      return super.handle(req);
    }
    const path = url.pathname.slice(4) + url.search;
    const privateRead =
      req.method === 'GET' && (path === '/auth/me' || path === '/orders?status=open');
    const cookie = privateRead
      ? parseCookie(this.documentRequest?.headers.get('cookie') ?? '')[SESSION_COOKIE_NAME]
      : undefined;
    let headers = req.headers.delete('Cookie');
    headers = headers.set(
      'X-Request-ID',
      requestId(this.documentRequest?.headers.get('x-request-id')),
    );
    if (cookie && /^[\w-]{43}$/.test(cookie)) {
      headers = headers.set('Cookie', `${SESSION_COOKIE_NAME}=${cookie}`);
    }
    return super.handle(
      req.clone({
        url: apiOrigin + path,
        headers,
        redirect: 'error',
      }),
    );
  }
}

const serverConfig: ApplicationConfig = {
  providers: [
    provideServerRendering(withRoutes(serverRoutes)),
    { provide: HttpBackend, useClass: ServerApiBackend },
  ],
};

export const config = mergeApplicationConfig(appConfig, serverConfig);
