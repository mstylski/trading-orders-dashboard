import { TestBed } from '@angular/core/testing';
import { DOCUMENT, PLATFORM_ID } from '@angular/core';
import { Observable, of, Subject } from 'rxjs';
import { AuthService } from '../../../core/auth.service';
import { FakeOrdersChannelSocket } from '../testing/orders-channel.fake';
import {
  changedEventId,
  OrdersChannel,
  ORDERS_CHANNEL_FACTORY,
  ORDERS_SYNC_CONFIG,
} from './orders-channel';

describe('OrdersChannel', () => {
  let channel: OrdersChannel;
  let sockets: FakeOrdersChannelSocket[];
  let changes: Subject<void>;
  let owner: number;
  let generation: number;
  let credentials: unknown[];
  let reestablish: ReturnType<typeof vi.fn>;

  function event(index: number) {
    return {
      schemaVersion: 1,
      eventId: '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
      occurredAt: '2026-11-26T12:00:00.000Z',
    };
  }
  function setup(platform = 'browser') {
    sockets = [];
    credentials = [];
    changes = new Subject();
    owner = 1;
    generation = 0;
    reestablish = vi.fn(
      () =>
        new Observable<void>((subscriber) => {
          ++generation;
          changes.next();
          subscriber.next();
          subscriber.complete();
        }),
    );
    TestBed.configureTestingModule({
      providers: [
        { provide: PLATFORM_ID, useValue: platform },
        {
          provide: AuthService,
          useValue: {
            changes,
            user: () => ({ id: owner }),
            get generation() {
              return generation;
            },
            isCurrent: (value: number) => value === generation,
            csrf: () => of('private-csrf'),
            invalidateCsrf: vi.fn(),
            reestablish,
          },
        },
        {
          provide: ORDERS_CHANNEL_FACTORY,
          useValue: (auth: unknown) => {
            credentials.push(auth);
            const socket = new FakeOrdersChannelSocket();
            sockets.push(socket);
            return socket;
          },
        },
      ],
    });
    channel = TestBed.inject(OrdersChannel);
    vi.spyOn(TestBed.inject(DOCUMENT), 'visibilityState', 'get').mockReturnValue('visible');
  }
  beforeEach(() => {
    vi.useFakeTimers();
    setup();
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('creates one connection for concurrent consumers and synchronizes on first subscription', () => {
    expect(sockets).toHaveLength(0);
    const first = vi.fn();
    const second = vi.fn();
    const releaseFirst = channel.start(1, first);
    const releaseSecond = channel.start(1, second);
    expect(sockets).toHaveLength(1);
    expect(credentials).toEqual([{ csrfToken: 'private-csrf', expectedOwnerId: 1 }]);
    expect(first).not.toHaveBeenCalled();
    sockets[0].emit('connect');
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    releaseFirst();
    expect(sockets[0].disconnected).toBe(false);
    releaseSecond();
    expect(sockets[0].disconnected).toBe(true);
    expect(sockets[0].listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('validates the event version and structure and bounds duplicate memory', () => {
    const changed = vi.fn();
    channel.start(1, changed);
    sockets[0].emit('connect');
    changed.mockClear();
    for (const payload of [
      null,
      {},
      { ...event(1), schemaVersion: 2 },
      { ...event(1), occurredAt: 'tomorrow' },
      { ...event(1), eventId: 'secret' },
    ])
      sockets[0].emit('orders.changed', payload);
    expect(changed).not.toHaveBeenCalled();
    sockets[0].emit('orders.changed', event(1));
    sockets[0].emit('orders.changed', event(1));
    expect(changed).toHaveBeenCalledOnce();
    for (let i = 2; i <= 257; ++i) sockets[0].emit('orders.changed', event(i));
    sockets[0].emit('orders.changed', event(257));
    expect(changed).toHaveBeenCalledTimes(257);
    sockets[0].emit('orders.changed', event(1));
    expect(changed).toHaveBeenCalledTimes(258);
    expect(changedEventId(event(1))).toBe(event(1).eventId);
  });

  it('backs off transport failures with jitter and synchronizes again after reconnect', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const changed = vi.fn();
    channel.start(1, changed);
    sockets[0].emit('connect');
    const stale = sockets[0].listeners.get('orders.changed')!;
    sockets[0].emit('disconnect');
    expect(channel.status()).toBe('reconnecting');
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    sockets[1].emit('connect_error', new Error('offline'));
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    sockets[2].emit('connect');
    stale(event(2));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(channel.status()).toBe('connected');
  });

  it('rechecks active views periodically and on visibility and focus restoration', () => {
    const changed = vi.fn();
    channel.start(1, changed);
    sockets[0].emit('connect');
    changed.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(changed).toHaveBeenCalledOnce();
    const document = TestBed.inject(DOCUMENT);
    document.dispatchEvent(new Event('visibilitychange'));
    document.defaultView!.dispatchEvent(new Event('focus'));
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('reestablishes identity on authentication rejection without an infinite denial loop', () => {
    channel.start(1, vi.fn());
    sockets[0].emit('connect_error', { data: { code: 'CSRF_INVALID' } });
    expect(reestablish).toHaveBeenCalledOnce();
    channel.start(1, vi.fn());
    sockets[1].emit('connect_error', { data: { code: 'CSRF_INVALID' } });
    expect(reestablish).toHaveBeenCalledOnce();
    expect(channel.status()).toBe('auth-required');
    vi.advanceTimersByTime(120_000);
    expect(sockets).toHaveLength(2);
    channel.retry();
    expect(reestablish).toHaveBeenCalledTimes(2);
  });

  it('keeps one periodic timer through transport failures and repeated reconnects', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const changed = vi.fn();
    channel.start(1, changed);
    sockets[0].emit('connect_error', new Error('offline'));
    vi.advanceTimersByTime(60_000);
    expect(changed).toHaveBeenCalledOnce();
    for (let i = 0; i < 3; ++i) {
      sockets.at(-1)!.emit('connect');
      expect(vi.getTimerCount()).toBe(1);
      sockets.at(-1)!.emit('disconnect');
      vi.advanceTimersByTime(500);
    }
    sockets.at(-1)!.emit('connect');
    changed.mockClear();
    vi.advanceTimersByTime(58_500);
    expect(changed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('keeps HTTP checks after persistent socket denial in a revalidated context', () => {
    const stale = vi.fn();
    channel.start(1, stale);
    sockets[0].emit('connect_error', { data: { code: 'CSRF_INVALID' } });
    const changed = vi.fn();
    channel.start(1, changed); // The store recreated after /auth/me confirmed the session.
    sockets[1].emit('connect_error', { data: { code: 'CSRF_INVALID' } });
    vi.advanceTimersByTime(180_000);
    expect(changed).toHaveBeenCalledTimes(3);
    expect(stale).not.toHaveBeenCalled();
    expect(reestablish).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('stops periodic checks when HTTP revalidation loses the session', () => {
    reestablish.mockImplementation(
      () =>
        new Observable<void>((subscriber) => {
          ++generation;
          owner = 0;
          changes.next();
          subscriber.complete();
        }),
    );
    const changed = vi.fn();
    channel.start(1, changed);
    sockets[0].emit('connect_error', { data: { code: 'UNAUTHENTICATED' } });
    vi.advanceTimersByTime(180_000);
    expect(changed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the configured interval only in visible views and removes resume listeners', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: ORDERS_SYNC_CONFIG,
          useValue: {
            checkIntervalMs: 100,
            coalesceMs: 40,
            retryInitialMs: 1_000,
            retryMaxMs: 30_000,
          },
        },
      ],
    });
    setup();
    const document = TestBed.inject(DOCUMENT);
    const changed = vi.fn();
    channel.start(1, changed);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.advanceTimersByTime(300);
    document.defaultView!.dispatchEvent(new Event('focus'));
    expect(changed).not.toHaveBeenCalled();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(100);
    expect(changed).toHaveBeenCalledTimes(2);
    TestBed.resetTestingModule();
    document.dispatchEvent(new Event('visibilitychange'));
    document.defaultView!.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(300);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry forbidden origins and keeps manual synchronization available', () => {
    const changed = vi.fn();
    channel.start(1, changed);
    sockets[0].emit('connect_error', { data: { code: 'ORIGIN_FORBIDDEN' } });
    expect(channel.status()).toBe('forbidden');
    vi.advanceTimersByTime(30_000);
    expect(sockets).toHaveLength(1);
    channel.retry();
    expect(changed).toHaveBeenCalledOnce();
    expect(reestablish).toHaveBeenCalledOnce();
  });

  it('resets the denial budget after a new explicit login context', () => {
    channel.start(1, vi.fn());
    sockets[0].emit('connect_error', { data: { code: 'CSRF_INVALID' } });
    channel.start(1, vi.fn());
    sockets[1].emit('connect_error', { data: { code: 'CSRF_INVALID' } });
    expect(channel.status()).toBe('auth-required');
    ++generation;
    owner = 2;
    changes.next();
    channel.start(2, vi.fn());
    expect(sockets).toHaveLength(3);
    sockets[2].emit('connect');
    expect(channel.status()).toBe('connected');
  });

  it('cancels an outstanding session reestablishment when its application is destroyed', () => {
    const cancelled = vi.fn();
    reestablish.mockImplementation(() => new Observable<void>(() => cancelled));
    channel.start(1, vi.fn());
    sockets[0].emit('orders.session-ended', { code: 'UNAUTHENTICATED' });
    expect(cancelled).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('removes old callbacks, listeners and timers on account changes and destruction', () => {
    const first = vi.fn();
    channel.start(1, first);
    sockets[0].emit('connect');
    const oldConnect = sockets[0].listeners.get('connect')!;
    const oldChanged = sockets[0].listeners.get('orders.changed')!;
    const oldError = sockets[0].listeners.get('connect_error')!;
    ++generation;
    owner = 2;
    changes.next();
    const second = vi.fn();
    channel.start(2, second);
    sockets[1].emit('connect');
    oldConnect(undefined);
    oldChanged(event(1));
    oldError({ data: { code: 'UNAUTHENTICATED' } });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(credentials.at(-1)).toEqual({ csrfToken: 'private-csrf', expectedOwnerId: 2 });
    TestBed.resetTestingModule();
    expect(sockets.every((socket) => socket.disconnected && !socket.listeners.size)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never opens a connection or schedules channel timers during SSR', () => {
    TestBed.resetTestingModule();
    setup('server');
    channel.start(1, vi.fn());
    expect(sockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
