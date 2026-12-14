import { OnModuleDestroy } from '@nestjs/common';
import { OnGatewayInit, WebSocketGateway } from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import proxyaddr from 'proxy-addr';
import { ipKeyGenerator } from 'express-rate-limit';
import type { IncomingMessage } from 'node:http';
import { positiveInteger } from '../auth/auth.config';
import { PrivateSession, SessionService, SocketAuthenticationError } from '../auth/session.service';
import { OrdersChanged, OrdersChangesService } from './orders-changes.service';
import { eventLog, requestId } from '../../contracts/observability.server';

interface Connection {
  socket: Socket;
  session: PrivateSession;
  expiry?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

@WebSocketGateway({
  path: '/api/orders-socket',
  namespace: '/orders',
  transports: ['websocket'],
  // CORS does not protect WebSocket upgrades. The namespace middleware below
  // explicitly checks Origin before admission to private events.
  maxHttpBufferSize: positiveInteger('ORDERS_WS_MAX_MESSAGE_BYTES', 4096),
  connectTimeout: 10_000,
  perMessageDeflate: false,
})
export class OrdersGateway implements OnGatewayInit<Namespace>, OnModuleDestroy {
  private readonly connections = new Map<string, Connection>();
  private readonly admissions = new Map<Socket, { digest: string; revoked: boolean }>();
  private readonly counted = new WeakSet<IncomingMessage>();
  private readonly attempts = new Map<string, { count: number; until: number }>();
  private readonly windowMs = positiveInteger('ORDERS_WS_ATTEMPT_WINDOW_SECONDS', 60) * 1000;
  private readonly maxAttempts = positiveInteger('ORDERS_WS_MAX_ATTEMPTS', 30);
  private readonly maxConnections = positiveInteger('ORDERS_WS_MAX_CONNECTIONS_PER_SESSION', 20);
  private readonly checkMs = positiveInteger('ORDERS_WS_SESSION_CHECK_SECONDS', 15) * 1000;
  private readonly trust = proxyaddr.compile(
    (process.env['TRUSTED_PROXIES'] ?? 'loopback')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  private checking = false;
  private interval?: ReturnType<typeof setInterval>;
  private detachTransport?: () => void;
  private detachRevocation?: () => void;
  private destroyed = false;

  constructor(
    private readonly sessions: SessionService,
    private readonly changes: OrdersChangesService,
  ) {}

  afterInit(namespace: Namespace): void {
    // Bound raw upgrades as well as namespace CONNECT attempts. Otherwise a
    // client can reserve Engine.IO transports without ever sending Socket.IO auth.
    namespace.server.engine.use(
      (
        req: IncomingMessage & { _query: Record<string, string | undefined> },
        _res: unknown,
        next: (error?: Error) => void,
      ) => {
        req.headers['x-request-id'] = requestId(req.headers['x-request-id']);
        try {
          if (!req._query['sid']) {
            this.takeAttempt(req);
            this.counted.add(req);
          }
          next();
        } catch {
          eventLog('api', 'warn', 'socket_upgrade_rejected');
          next(new Error('Connection attempt limit exceeded'));
        }
      },
    );
    namespace.use((socket, next) => {
      void this.admit(socket)
        .then(() => next())
        .catch((error: unknown) => {
          eventLog('api', 'warn', 'socket_rejected', {
            requestId: requestId(socket.request.headers['x-request-id']),
          });
          next(
            error instanceof SocketAuthenticationError
              ? error
              : new SocketAuthenticationError('TRANSPORT_UNAVAILABLE'),
          );
        });
    });
    this.detachTransport = this.changes.attach((owner, event) => this.deliver(owner, event));
    this.detachRevocation = this.sessions.onRevoked((digest) => {
      for (const admission of this.admissions.values()) {
        if (admission.digest === digest) admission.revoked = true;
      }
      for (const connection of this.connections.values()) {
        if (connection.session.digest === digest) this.end(connection);
      }
    });
    this.interval = setInterval(() => {
      void this.checkSessions();
    }, this.checkMs);
    this.interval.unref();
  }

  private takeAttempt(request: IncomingMessage): void {
    const now = Date.now();
    for (const [key, value] of this.attempts) {
      if (value.until <= now) this.attempts.delete(key);
    }
    // Same trust boundary as Express: direct untrusted clients cannot choose
    // their address through X-Forwarded-For. The edge replaces that header.
    const key = ipKeyGenerator(proxyaddr(request, this.trust));
    let attempts = this.attempts.get(key);
    if (!attempts) {
      if (this.attempts.size >= 10_000) throw new SocketAuthenticationError('RATE_LIMITED');
      attempts = { count: 0, until: now + this.windowMs };
      this.attempts.set(key, attempts);
    }
    if (++attempts.count > this.maxAttempts) throw new SocketAuthenticationError('RATE_LIMITED');
  }

  private async admit(socket: Socket): Promise<void> {
    if (!this.counted.has(socket.request)) this.takeAttempt(socket.request);
    const auth = socket.handshake.auth as Record<string, unknown>;
    const session = await this.sessions.authenticateSocket(
      socket.handshake.headers.cookie,
      socket.handshake.headers.origin,
      auth['csrfToken'],
      auth['expectedOwnerId'],
    );
    const admission = { digest: session.digest, revoked: false };
    this.admissions.set(socket, admission);
    try {
      await socket.join(`user:${session.user.id}`);
      // Bind revocation before the final DB read: its snapshot can be valid even
      // if a logout commits while that read's result is awaiting continuation.
      if (!(await this.sessions.isCurrent(session)) || admission.revoked)
        throw new SocketAuthenticationError('UNAUTHENTICATED');
      if (this.destroyed || socket.conn.readyState !== 'open')
        throw new SocketAuthenticationError('TRANSPORT_UNAVAILABLE');
      const count = [...this.connections.values()].filter(
        (item) => item.session.digest === session.digest,
      ).length;
      if (count >= this.maxConnections) throw new SocketAuthenticationError('RATE_LIMITED');
      const connection: Connection = { socket, session };
      this.armExpiry(connection);
      this.connections.set(socket.id, connection);
      connection.cleanup = () => this.remove(connection);
      socket.once('disconnect', connection.cleanup);
      // Transport close can precede Socket.IO's final namespace admission tick.
      socket.conn.once('close', connection.cleanup);
    } finally {
      this.admissions.delete(socket);
    }
  }

  private armExpiry(connection: Connection): void {
    connection.expiry = setTimeout(
      () => {
        if (Date.now() >= connection.session.expiresAt.getTime()) this.end(connection);
        else this.armExpiry(connection);
      },
      Math.min(2_147_483_647, Math.max(0, connection.session.expiresAt.getTime() - Date.now())),
    );
    connection.expiry.unref();
  }

  private remove(connection: Connection): void {
    if (this.connections.has(connection.socket.id))
      eventLog('api', 'info', 'socket_ended', {
        requestId: requestId(connection.socket.request.headers['x-request-id']),
      });
    clearTimeout(connection.expiry);
    if (connection.cleanup) {
      connection.socket.off('disconnect', connection.cleanup);
      connection.socket.conn.off('close', connection.cleanup);
    }
    this.connections.delete(connection.socket.id);
  }

  private end(connection: Connection): void {
    this.remove(connection);
    connection.socket.emit('orders.session-ended', { code: 'UNAUTHENTICATED' });
    connection.socket.disconnect(true);
  }

  private async current(connection: Connection): Promise<boolean> {
    if (
      Date.now() >= connection.session.expiresAt.getTime() ||
      !(await this.sessions.isCurrent(connection.session))
    ) {
      this.end(connection);
      return false;
    }
    return this.connections.get(connection.socket.id) === connection;
  }

  private async deliver(owner: number, event: OrdersChanged): Promise<void> {
    // Validate each session in PostgreSQL immediately before private delivery.
    // Per-socket emission avoids admitting an invalid session through a room broadcast.
    await Promise.all(
      [...this.connections.values()]
        .filter((item) => item.session.user.id === owner)
        .map(async (connection) => {
          if (await this.current(connection)) connection.socket.emit('orders.changed', event);
        }),
    );
  }

  private async checkSessions(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      await Promise.all(
        [...this.connections.values()].map(async (connection) => {
          try {
            await this.current(connection);
          } catch {
            connection.socket.disconnect(true);
            this.remove(connection);
          }
        }),
      );
    } finally {
      this.checking = false;
    }
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.interval) clearInterval(this.interval);
    this.detachTransport?.();
    this.detachRevocation?.();
    for (const connection of this.connections.values()) {
      this.remove(connection);
      connection.socket.disconnect(true);
    }
    this.attempts.clear();
  }
}
