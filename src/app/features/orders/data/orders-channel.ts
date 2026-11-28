import { isPlatformBrowser } from '@angular/common';
import {
  DestroyRef,
  DOCUMENT,
  inject,
  Injectable,
  InjectionToken,
  PLATFORM_ID,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { io, Socket } from 'socket.io-client';
import { finalize, Subscription } from 'rxjs';
import { AuthService } from '../../../core/auth.service';
import { isRecord } from '../../../shared/util/type-guards';

export const ORDERS_SYNC_CONFIG = new InjectionToken('ORDERS_SYNC_CONFIG', {
  providedIn: 'root',
  factory: () => ({
    checkIntervalMs: 60_000,
    coalesceMs: 40,
    retryInitialMs: 1_000,
    retryMaxMs: 30_000,
  }),
});
export type OrdersChannelSocket = Pick<
  Socket,
  'on' | 'removeAllListeners' | 'connect' | 'disconnect'
>;
export const ORDERS_CHANNEL_FACTORY = new InjectionToken<
  (auth: { csrfToken: string; expectedOwnerId: number }) => OrdersChannelSocket
>('ORDERS_CHANNEL_FACTORY', {
  providedIn: 'root',
  factory: () => (auth) =>
    io('/orders', {
      path: '/api/orders-socket',
      transports: ['websocket'],
      withCredentials: true,
      autoConnect: false,
      reconnection: false,
      timeout: 10_000,
      auth,
    }),
});
export type OrdersChannelStatus =
  'idle' | 'connecting' | 'connected' | 'reconnecting' | 'auth-required' | 'forbidden';
export function changedEventId(value: unknown): string | null {
  if (
    !isRecord(value) ||
    value['schemaVersion'] !== 1 ||
    typeof value['eventId'] !== 'string' ||
    !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value['eventId']) ||
    typeof value['occurredAt'] !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value['occurredAt']) ||
    !Number.isFinite(Date.parse(value['occurredAt']))
  )
    return null;
  return value['eventId'].toLowerCase();
}

/** One private connection per browser application; quotes keep their own lifecycle. */
@Injectable({ providedIn: 'root' })
export class OrdersChannel {
  private readonly auth = inject(AuthService);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly createSocket = inject(ORDERS_CHANNEL_FACTORY);
  private readonly config = inject(ORDERS_SYNC_CONFIG);
  private readonly state = signal<OrdersChannelStatus>('idle');
  readonly status = this.state.asReadonly();
  private listeners = new Set<() => void>();
  private seen = new Set<string>();
  private socket?: OrdersChannelSocket;
  private csrf?: Subscription;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private checkTimer?: ReturnType<typeof setInterval>;
  private owner?: number;
  private epoch = 0;
  private attempts = 0;
  private authFailures = 0;
  private recovering = false;

  constructor() {
    this.auth.changes.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      if (!this.recovering) this.authFailures = 0;
      this.stop();
    });
    if (this.browser) {
      const resume = () => {
        if (this.document.visibilityState === 'visible') this.notify();
      };
      const pageshow = (event: PageTransitionEvent) => {
        if (event.persisted) resume();
      };
      this.document.defaultView?.addEventListener('focus', resume);
      this.document.defaultView?.addEventListener('pageshow', pageshow);
      this.document.addEventListener('visibilitychange', resume);
      this.destroyRef.onDestroy(() => {
        this.document.defaultView?.removeEventListener('focus', resume);
        this.document.defaultView?.removeEventListener('pageshow', pageshow);
        this.document.removeEventListener('visibilitychange', resume);
      });
    }
    this.destroyRef.onDestroy(() => this.stop());
  }

  start(owner: number, changed: () => void): () => void {
    if (!this.browser || this.destroyRef.destroyed || this.auth.user()?.id !== owner)
      return () => undefined;
    if (this.owner !== undefined && this.owner !== owner) this.stop();
    this.listeners.add(changed);
    if (this.owner === undefined) {
      this.owner = owner;
      const generation = this.auth.generation;
      // This timer belongs to the confirmed HTTP context, not the socket attempt.
      this.checkTimer = setInterval(() => {
        if (
          this.owner === owner &&
          this.auth.isCurrent(generation) &&
          this.auth.user()?.id === owner &&
          this.document.visibilityState === 'visible'
        )
          this.notify();
      }, this.config.checkIntervalMs);
      if (this.authFailures < 2) this.connect();
      else this.state.set('auth-required');
    } else if (this.status() === 'connected') changed();
    return () => {
      this.listeners.delete(changed);
      if (!this.listeners.size) this.stop();
    };
  }

  retry(): void {
    this.notify();
    if (this.status() === 'auth-required' || this.status() === 'forbidden') {
      this.authFailures = 0;
      this.reestablish();
    } else if (this.owner !== undefined && this.status() !== 'connected') {
      clearTimeout(this.retryTimer);
      this.connect();
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private connect(): void {
    const owner = this.owner;
    if (owner === undefined || this.destroyRef.destroyed) return;
    this.releaseSocket();
    const epoch = ++this.epoch;
    const generation = this.auth.generation;
    const current = () =>
      this.owner === owner &&
      this.epoch === epoch &&
      this.auth.isCurrent(generation) &&
      !this.destroyRef.destroyed;
    this.state.set(this.attempts ? 'reconnecting' : 'connecting');
    this.csrf = this.auth.csrf(owner).subscribe({
      next: (csrfToken) => {
        if (!current()) return;
        let socket: OrdersChannelSocket;
        try {
          socket = this.createSocket({ csrfToken, expectedOwnerId: owner });
        } catch {
          this.scheduleRetry();
          return;
        }
        this.socket = socket;
        socket.on('connect', () => {
          if (!current()) return;
          this.attempts = 0;
          this.authFailures = 0;
          this.state.set('connected');
          this.notify(); // Including the first subscription: close the SSR-to-channel gap.
        });
        socket.on('orders.changed', (payload: unknown) => {
          if (!current() || this.status() !== 'connected') return;
          const id = changedEventId(payload);
          if (!id || this.seen.has(id)) return;
          this.seen.add(id);
          if (this.seen.size > 256) this.seen.delete(this.seen.values().next().value!);
          this.notify();
        });
        socket.on('orders.session-ended', () => {
          if (current()) this.recoverAuthentication();
        });
        socket.on('connect_error', (error: unknown) => {
          if (!current()) return;
          const data = isRecord(error) && isRecord(error['data']) ? error['data'] : null;
          const code = data?.['code'];
          if (code === 'ORIGIN_FORBIDDEN') {
            this.releaseSocket();
            this.state.set('forbidden');
          } else if (
            ['UNAUTHENTICATED', 'CSRF_INVALID', 'AUTH_CONTEXT_CHANGED'].includes(String(code))
          )
            this.recoverAuthentication();
          else this.scheduleRetry();
        });
        socket.on('disconnect', () => {
          if (current()) this.scheduleRetry();
        });
        socket.connect();
      },
      error: () => {
        if (current()) this.scheduleRetry();
      },
    });
  }

  private recoverAuthentication(): void {
    this.releaseSocket();
    clearTimeout(this.retryTimer);
    ++this.epoch;
    this.state.set('auth-required');
    this.auth.invalidateCsrf();
    // A fresh session and CSRF can repair a rotation once. Persistent denial waits for a user retry.
    if (++this.authFailures < 2) {
      this.reestablish();
    }
  }

  private reestablish(): void {
    if (this.recovering || this.destroyRef.destroyed) return;
    this.recovering = true;
    this.auth
      .reestablish()
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.recovering = false;
        }),
      )
      .subscribe();
  }

  private scheduleRetry(): void {
    this.releaseSocket();
    ++this.epoch;
    clearTimeout(this.retryTimer);
    this.state.set('reconnecting');
    const base = Math.min(
      this.config.retryInitialMs * 2 ** Math.min(this.attempts++, 10),
      this.config.retryMaxMs,
    );
    this.retryTimer = setTimeout(
      () => this.connect(),
      Math.floor(base * (0.5 + Math.random() * 0.5)),
    );
  }

  private releaseSocket(): void {
    this.csrf?.unsubscribe();
    this.csrf = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.removeAllListeners();
    socket?.disconnect();
  }

  private stop(): void {
    ++this.epoch;
    clearTimeout(this.retryTimer);
    clearInterval(this.checkTimer);
    this.checkTimer = undefined;
    this.releaseSocket();
    this.owner = undefined;
    this.listeners.clear();
    this.seen.clear();
    this.attempts = 0;
    this.state.set('idle');
  }
}
