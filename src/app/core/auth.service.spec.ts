import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { provideHttpClientTesting, HttpTestingController } from '@angular/common/http/testing';
import { PLATFORM_ID, TransferState } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthService, authStateKey } from './auth.service';
import { ordersAuthInterceptor } from './orders-auth.interceptor';
import { ordersStateKey } from '../features/orders/data/orders-api.service';
import { OrdersChannel, ORDERS_CHANNEL_FACTORY } from '../features/orders/data/orders-channel';
import { FakeOrdersChannelSocket } from '../features/orders/testing/orders-channel.fake';
import { OrdersStore } from '../features/orders/state/orders.store';
import { QuotesService } from '../features/orders/data/quotes.service';
import { QUOTE_SOCKET_FACTORY } from '../features/orders/data/quote-socket';
import { FakeSocket, testData } from '../features/orders/testing/fixtures';
import { ORDERS_DATA_CONFIG, ordersDataConfig } from '../features/orders/data/orders-data.config';

describe('Authentication', () => {
  function setup(platform: string) {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([ordersAuthInterceptor])),
        provideHttpClientTesting(),
        { provide: PLATFORM_ID, useValue: platform },
      ],
    });
    return {
      auth: TestBed.inject(AuthService),
      state: TestBed.inject(TransferState),
      http: TestBed.inject(HttpTestingController),
      client: TestBed.inject(HttpClient),
    };
  }

  function session(login = 'demo-a', id = 1, expiresAt = 61_000) {
    return {
      user: { id, login },
      response: {
        headers: {
          Date: new Date(1000).toUTCString(),
          'X-Session-Expires-At': String(expiresAt),
        },
      },
    };
  }

  function restore(auth: AuthService, http: HttpTestingController, expiresAt?: number) {
    auth.initialize().subscribe();
    const me = http.expectOne('/api/auth/me');
    expect(me.request.transferCache).toBe(false);
    const { user, response } = session('demo-a', 1, expiresAt);
    me.flush({ ...user, ignored: 'private' }, response);
  }

  it('keeps coordinated HTTP synchronization after real session revalidation and persistent socket denial', () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeOrdersChannelSocket[] = [];
      TestBed.configureTestingModule({
        providers: [
          OrdersStore,
          QuotesService,
          { provide: ORDERS_DATA_CONFIG, useValue: ordersDataConfig },
          { provide: QUOTE_SOCKET_FACTORY, useValue: () => new FakeSocket() },
          {
            provide: ORDERS_CHANNEL_FACTORY,
            useValue: () => {
              const socket = new FakeOrdersChannelSocket();
              sockets.push(socket);
              return socket;
            },
          },
        ],
      });
      const { auth, http } = setup('browser');
      restore(auth, http, 301_000);
      const first = TestBed.inject(OrdersStore);
      first.startSynchronization();
      http.expectOne('/api/auth/csrf').flush({ token: 'first', userId: 1 });
      sockets[0].emit('connect_error', { data: { code: 'CSRF_INVALID' } });
      expect(auth.user()).toBeNull();
      http.expectOne('/api/auth/me').flush(session().user, session('demo-a', 1, 301_000).response);
      const current = TestBed.runInInjectionContext(() => new OrdersStore());
      current.startSynchronization();
      http.expectOne('/api/auth/csrf').flush({ token: 'second', userId: 1 });
      sockets[1].emit('connect_error', { data: { code: 'CSRF_INVALID' } });
      expect(TestBed.inject(OrdersChannel).status()).toBe('auth-required');
      vi.advanceTimersByTime(60_040);
      http.expectOne('/api/orders?status=open').flush({ data: testData.orders });
      http.expectOne('/api/instruments').flush(testData.instruments);
      http.expectOne('/api/contract-types').flush(testData.contracts);
      expect(current.status()).toBe('ready');
      expect(first.status()).toBe('idle');
      expect(auth.user()).toEqual(session().user);
      http.expectNone('/api/auth/me');
      expect(sockets).toHaveLength(2);
      http.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('expires the real session on a recovery GET 401 and cancels dictionaries and channel timers', () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeOrdersChannelSocket();
      TestBed.configureTestingModule({
        providers: [
          OrdersStore,
          QuotesService,
          { provide: ORDERS_DATA_CONFIG, useValue: ordersDataConfig },
          { provide: QUOTE_SOCKET_FACTORY, useValue: () => new FakeSocket() },
          { provide: ORDERS_CHANNEL_FACTORY, useValue: () => socket },
        ],
      });
      const { auth, http } = setup('browser');
      restore(auth, http, 301_000);
      const store = TestBed.inject(OrdersStore);
      store.load();
      http.expectOne('/api/instruments').flush(testData.instruments);
      http.expectOne('/api/contract-types').flush(testData.contracts);
      http
        .expectOne('/api/orders?status=open')
        .flush({}, { status: 500, statusText: 'Unavailable' });
      store.startSynchronization();
      http.expectOne('/api/auth/csrf').flush({ token: 'csrf', userId: 1 });
      socket.emit('connect');
      vi.advanceTimersByTime(40);
      const instruments = http.expectOne('/api/instruments');
      const contracts = http.expectOne('/api/contract-types');
      http
        .expectOne('/api/orders?status=open')
        .flush({}, { status: 401, statusText: 'Unauthorized' });
      expect(auth.user()).toBeNull();
      expect(store.status()).toBe('idle');
      expect(instruments.cancelled && contracts.cancelled).toBe(true);
      expect(socket.disconnected).toBe(true);
      expect(socket.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(180_000);
      http.expectNone(() => true);
      http.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('resolves the current account on the server and transfers only its public DTO and lifetime', () => {
    const { auth, state, http } = setup('server');
    restore(auth, http);
    expect(auth.user()).toEqual(session().user);
    const initial = JSON.parse(state.toJson())['auth-session'];
    expect(initial).toEqual({ user: session().user, remainingMs: expect.any(Number) });
    expect(initial.remainingMs).toBeGreaterThan(0);
    expect(initial.remainingMs).toBeLessThanOrEqual(60_000);
    http.verify();
  });

  it.each([
    { status: 401, statusText: 'Unauthorized', result: null },
    { status: 503, statusText: 'Unavailable', result: 'unavailable' },
  ])(
    'transfers the session-check result for HTTP $status without requesting CSRF',
    ({ status, statusText, result }) => {
      const { auth, state, http } = setup('server');
      auth.initialize().subscribe();
      http.expectOne('/api/auth/me').flush(null, { status, statusText });
      expect(auth.user()).toBeNull();
      expect(auth.unavailable()).toBe(status !== 401);
      expect(JSON.parse(state.toJson())).toEqual({ 'auth-session': result });
      http.verify();
    },
  );

  it('restores transferred auth data once and uses the API afterwards', () => {
    const { auth, http, state } = setup('browser');
    state.set(authStateKey, { user: session().user, remainingMs: 60_000 });
    auth.initialize().subscribe();
    expect(auth.user()).toEqual(session().user);
    expect(state.hasKey(authStateKey)).toBe(false);
    http.expectNone('/api/auth/me');
    restore(auth, http);
    http.verify();
  });

  it('expires a transferred session after the initial render when document hydration is delayed', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { auth, state, http } = setup('browser');
      state.set(authStateKey, { user: session().user, remainingMs: 500 });
      vi.advanceTimersByTime(1000);
      auth.initialize().subscribe();
      expect(auth.user()).toEqual(session().user);
      vi.runOnlyPendingTimers();
      expect(auth.user()).toBeNull();
      http.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('submits an explicit login even when the server still has the previous account', () => {
    const { auth, http } = setup('browser');
    restore(auth, http);
    auth.expire();

    const completed = vi.fn();
    auth.login('demo-b', 'example-password').subscribe(completed);
    http.expectOne('/api/auth/csrf').flush({ token: 'previous-session-token', userId: 1 });

    const login = http.expectOne('/api/auth/login');
    expect(login.request.headers.get('X-CSRF-Token')).toBe('previous-session-token');
    expect(login.request.body).toEqual({ login: 'demo-b', password: 'example-password' });
    const { user, response } = session('demo-b', 2);
    login.flush(user, response);

    expect(auth.user()).toEqual(user);
    expect(completed).toHaveBeenCalledOnce();
    http.verify();
  });

  it('reports a login response for the wrong account without restoring it', () => {
    const { auth, http } = setup('browser');
    restore(auth, http);
    auth.expire();

    const failed = vi.fn();
    auth.login('demo-b', 'example-password').subscribe({ error: failed });
    http.expectOne('/api/auth/csrf').flush({ token: 'previous-session-token', userId: 1 });
    const { user, response } = session();
    http.expectOne('/api/auth/login').flush(user, response);

    expect(failed).toHaveBeenCalledOnce();
    expect(auth.user()).toBeNull();
    http.verify();
  });

  it('cancels an in-flight private read at expiry', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { auth, http, client } = setup('browser');
      restore(auth, http, 2500);
      const delivered = vi.fn();
      client.get('/api/orders?status=open').subscribe(delivered);
      const request = http.expectOne('/api/orders?status=open');
      expect(request.request.headers.get('X-Expected-Order-Owner')).toBe('1');
      vi.advanceTimersByTime(1600);
      expect(auth.user()).toBeNull();
      expect(request.cancelled).toBe(true);
      expect(delivered).not.toHaveBeenCalled();
      http.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('never submits a pending write when the cookie belongs to another account', () => {
    const { auth, http, client } = setup('browser');
    restore(auth, http);
    client.post('/api/orders', {}).subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'different-session', userId: 2 });
    http.expectNone((req) => req.method === 'POST');
    expect(auth.user()).toBeNull();
    http.verify();
  });

  it('clears the local session when logout finds a different account', () => {
    const { auth, http } = setup('browser');
    restore(auth, http);
    const completed = vi.fn();
    auth.logout().subscribe(completed);
    http.expectOne('/api/auth/csrf').flush({ token: 'other-account-token', userId: 2 });

    http.expectNone('/api/auth/logout');
    expect(auth.user()).toBeNull();
    expect(completed).toHaveBeenCalledOnce();
    http.verify();
  });

  it('clears the private view when the order request no longer matches the cookie owner', () => {
    const { auth, http, client } = setup('browser');
    restore(auth, http);
    const delivered = vi.fn();
    client.post('/api/orders', {}).subscribe(delivered);
    http.expectOne('/api/auth/csrf').flush({ token: 'current-token', userId: 1 });
    const order = http.expectOne('/api/orders');
    expect(order.request.headers.get('X-Expected-Order-Owner')).toBe('1');
    expect(order.request.headers.get('X-CSRF-Token')).toBe('current-token');
    order.flush(null, { status: 401, statusText: 'Unauthorized' });
    expect(auth.user()).toBeNull();
    expect(delivered).not.toHaveBeenCalled();
    http.verify();
  });
});

// Tab messages deliberately contain no user, cookie, CSRF token or pending data.
describe('Authentication between tabs', () => {
  class Channel {
    static instances: Channel[] = [];
    readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();
    readonly postMessage = vi.fn();
    readonly close = vi.fn();
    readonly addEventListener = vi.fn(
      (type: string, listener: (event: MessageEvent<unknown>) => void) => {
        if (type === 'message') this.listeners.add(listener);
      },
    );
    readonly removeEventListener = vi.fn(
      (type: string, listener: (event: MessageEvent<unknown>) => void) => {
        if (type === 'message') this.listeners.delete(listener);
      },
    );
    constructor(readonly name: string) {
      Channel.instances.push(this);
    }
    receive(data: unknown = { type: 'session-changed' }): void {
      for (const listener of this.listeners) listener({ data } as MessageEvent<unknown>);
    }
  }

  beforeEach(() => {
    Channel.instances = [];
    vi.stubGlobal('BroadcastChannel', Channel);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  function setup(platform = 'browser', orderSocket?: FakeOrdersChannelSocket) {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([ordersAuthInterceptor])),
        provideHttpClientTesting(),
        { provide: PLATFORM_ID, useValue: platform },
        {
          provide: ORDERS_CHANNEL_FACTORY,
          useValue: () => orderSocket ?? new FakeOrdersChannelSocket(),
        },
      ],
    });
    return {
      auth: TestBed.inject(AuthService),
      http: TestBed.inject(HttpTestingController),
      client: TestBed.inject(HttpClient),
    };
  }

  function me(http: HttpTestingController, id = 1) {
    http.expectOne('/api/auth/me').flush(
      { id, login: `demo-${id === 1 ? 'a' : 'b'}` },
      {
        headers: {
          Date: new Date(1000).toUTCString(),
          'X-Session-Expires-At': '61000',
        },
      },
    );
  }

  function signedIn() {
    const result = setup();
    result.auth.initialize().subscribe();
    me(result.http);
    return { ...result, channel: Channel.instances[0] };
  }

  it('opens one channel in the browser and never opens one on the server', () => {
    const server = setup('server');
    server.auth.initialize().subscribe();
    me(server.http);
    expect(Channel.instances).toHaveLength(0);
    server.http.verify();
    TestBed.resetTestingModule();

    const browser = setup();
    browser.auth.initialize().subscribe();
    me(browser.http);
    browser.auth.initialize().subscribe();
    me(browser.http);
    expect(Channel.instances).toHaveLength(1);
    expect(Channel.instances[0].name).toBe('trading-orders-auth');
    expect(Channel.instances[0].addEventListener).toHaveBeenCalledOnce();
    expect(Channel.instances[0].postMessage).not.toHaveBeenCalled();
    browser.http.verify();
  });

  it('announces successful login and logout with only a state-change hint', () => {
    const { auth, http, channel } = signedIn();
    auth.login('demo-b', 'example-password').subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'pre-login-token', userId: 1 });
    http.expectOne('/api/auth/login').flush(
      { id: 2, login: 'demo-b' },
      {
        headers: { Date: new Date(1000).toUTCString(), 'X-Session-Expires-At': '61000' },
      },
    );
    expect(auth.user()?.id).toBe(2);
    expect(channel.postMessage.mock.calls).toEqual([[{ type: 'session-changed' }]]);
    auth.logout().subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'logout-token', userId: 2 });
    http.expectOne('/api/auth/logout').flush(null, { status: 204, statusText: 'No Content' });
    expect(auth.user()).toBeNull();
    expect(channel.postMessage.mock.calls).toEqual([
      [{ type: 'session-changed' }],
      [{ type: 'session-changed' }],
    ]);
    http.verify();
  });

  it('keeps its own logout alive when the server ends the order socket before the HTTP response', () => {
    const socket = new FakeOrdersChannelSocket();
    const { auth, http } = setup('browser', socket);
    auth.initialize().subscribe();
    me(http);
    TestBed.inject(OrdersChannel).start(1, vi.fn());
    http.expectOne('/api/auth/csrf').flush({ token: 'socket-token', userId: 1 });
    socket.emit('connect');
    const completed = vi.fn();
    auth.logout().subscribe(completed);
    http.expectOne('/api/auth/csrf').flush({ token: 'logout-token', userId: 1 });
    const logout = http.expectOne('/api/auth/logout');
    const generation = auth.generation;
    socket.emit('orders.session-ended', { code: 'UNAUTHENTICATED' });
    expect(logout.cancelled).toBe(false);
    expect(socket.disconnected).toBe(true);
    expect(socket.listeners.size).toBe(0);
    expect(auth.generation).toBe(generation);
    expect(completed).not.toHaveBeenCalled();
    http.expectNone('/api/auth/me');
    logout.flush(null, { status: 204, statusText: 'No Content' });
    expect(completed).toHaveBeenCalledOnce();
    expect(auth.user()).toBeNull();
    expect(Channel.instances[0].postMessage.mock.calls).toEqual([[{ type: 'session-changed' }]]);
    http.expectNone('/api/auth/me');
    http.verify();
  });

  it('checks the ended socket session after an uncertain logout response settles', () => {
    const socket = new FakeOrdersChannelSocket();
    const { auth, http } = setup('browser', socket);
    auth.initialize().subscribe();
    me(http);
    TestBed.inject(OrdersChannel).start(1, vi.fn());
    http.expectOne('/api/auth/csrf').flush({ token: 'socket-token', userId: 1 });
    socket.emit('connect');
    const failed = vi.fn();
    auth.logout().subscribe({ error: failed });
    http.expectOne('/api/auth/csrf').flush({ token: 'logout-token', userId: 1 });
    const logout = http.expectOne('/api/auth/logout');
    socket.emit('orders.session-ended', { code: 'UNAUTHENTICATED' });
    http.expectNone('/api/auth/me');
    logout.flush({}, { status: 503, statusText: 'Unavailable' });
    expect(failed).toHaveBeenCalledOnce();
    http.expectOne('/api/auth/me').flush(null, { status: 401, statusText: 'Unauthorized' });
    expect(auth.user()).toBeNull();
    http.verify();
  });

  it('immediately invalidates private requests before backend verification and never echoes a hint', () => {
    const { auth, http, client, channel } = signedIn();
    const generation = auth.generation;
    const changed = vi.fn(() => expect(auth.user()).toBeNull());
    auth.changes.subscribe(changed);
    const delivered = vi.fn();
    client.get('/api/orders?status=open').subscribe(delivered);
    const privateRequest = http.expectOne('/api/orders?status=open');
    channel.receive();
    expect(auth.user()).toBeNull();
    expect(auth.isCurrent(generation)).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
    expect(privateRequest.cancelled).toBe(true);
    expect(delivered).not.toHaveBeenCalled();
    http.expectOne('/api/auth/me').flush(null, { status: 401, statusText: 'Unauthorized' });
    expect(auth.user()).toBeNull();
    expect(channel.postMessage).not.toHaveBeenCalled();
    http.verify();
  });

  it('restores only the verified account and fetches a fresh CSRF token for its next write', () => {
    const { auth, http, client, channel } = signedIn();
    auth.csrf(1).subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'old-csrf', userId: 1 });
    channel.receive();
    expect(auth.user()).toBeNull();
    me(http, 2);
    expect(auth.user()).toEqual({ id: 2, login: 'demo-b' });
    client.post('/api/orders', { symbol: 'EURUSD' }).subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'fresh-csrf', userId: 2 });
    const write = http.expectOne('/api/orders');
    expect(write.request.headers.get('X-CSRF-Token')).toBe('fresh-csrf');
    expect(write.request.headers.get('X-Expected-Order-Owner')).toBe('2');
    write.flush({});
    expect(channel.postMessage).not.toHaveBeenCalled();
    http.verify();
  });

  it('supersedes older me checks without a communication loop', () => {
    const { auth, http, channel } = signedIn();
    channel.receive();
    const oldCheck = http.expectOne('/api/auth/me');
    channel.receive();
    expect(oldCheck.cancelled).toBe(true);
    me(http, 2);
    expect(auth.user()?.id).toBe(2);
    expect(() => oldCheck.flush({ id: 1, login: 'demo-a' })).toThrow(/cancelled/i);
    expect(auth.user()?.id).toBe(2);
    expect(channel.postMessage).not.toHaveBeenCalled();
    http.verify();
  });

  it('never replays a retained CSRF observable after changing the session', () => {
    const { auth, http, channel } = signedIn();
    const oldToken = auth.csrf(1);
    const first = vi.fn();
    oldToken.subscribe(first);
    http.expectOne('/api/auth/csrf').flush({ token: 'old-token', userId: 1 });
    expect(first).toHaveBeenCalledWith('old-token');
    channel.receive();
    me(http, 2);
    const replay = vi.fn();
    oldToken.subscribe(replay);
    expect(replay).not.toHaveBeenCalled();
    http.expectNone('/api/auth/csrf');
    auth.csrf(2).subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'new-token', userId: 2 });
    http.verify();
  });

  it('does not start a deferred CSRF request from an invalidated context', () => {
    const { auth, http, channel } = signedIn();
    const oldToken = auth.csrf(1);
    channel.receive();
    me(http, 2);
    const delivered = vi.fn();
    oldToken.subscribe(delivered);
    expect(delivered).not.toHaveBeenCalled();
    http.expectNone('/api/auth/csrf');
    http.verify();
  });

  it('keeps the current dashboard context during a same-account focus check', async () => {
    const { auth, http, client } = signedIn();
    const owner = auth.user();
    const generation = auth.generation;
    const changed = vi.fn();
    auth.changes.subscribe(changed);
    const delivered = vi.fn();
    client.get('/api/orders?status=open').subscribe(delivered);
    const orders = http.expectOne('/api/orders?status=open');

    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();

    expect(auth.user()).toBe(owner);
    expect(auth.generation).toBe(generation);
    expect(orders.cancelled).toBe(false);
    me(http);
    expect(auth.user()).toBe(owner);
    expect(auth.generation).toBe(generation);
    expect(changed).not.toHaveBeenCalled();
    orders.flush({ data: [] });
    expect(delivered).toHaveBeenCalledWith({ data: [] });
    http.verify();
  });

  it('fetches a fresh CSRF token after a same-account focus check', async () => {
    const { auth, http, client } = signedIn();
    const owner = auth.user();
    auth.csrf(1).subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'cached-token', userId: 1 });

    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    me(http);
    expect(auth.user()).toBe(owner);

    client.post('/api/orders', { symbol: 'EURUSD' }).subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'fresh-token', userId: 1 });
    const write = http.expectOne('/api/orders');
    expect(write.request.headers.get('X-CSRF-Token')).toBe('fresh-token');
    expect(write.request.headers.get('X-Expected-Order-Owner')).toBe('1');
    write.flush({});
    http.verify();
  });

  it('cancels an already-running focus check when logout starts and completes the logout', async () => {
    const { auth, http, channel } = signedIn();
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    const previousCheck = http.expectOne('/api/auth/me');

    const completed = vi.fn();
    auth.logout().subscribe(completed);
    expect(previousCheck.cancelled).toBe(true);
    http.expectOne('/api/auth/csrf').flush({ token: 'logout-token', userId: 1 });
    const logout = http.expectOne('/api/auth/logout');
    expect(logout.request.headers.get('X-Expected-Session-Owner')).toBe('1');
    expect(logout.request.headers.get('X-CSRF-Token')).toBe('logout-token');
    logout.flush(null, { status: 204, statusText: 'No Content' });

    expect(completed).toHaveBeenCalledOnce();
    expect(auth.user()).toBeNull();
    expect(() =>
      previousCheck.flush(
        { id: 1, login: 'demo-a' },
        { headers: { Date: new Date(1000).toUTCString(), 'X-Session-Expires-At': '61000' } },
      ),
    ).toThrow(/cancelled/i);
    expect(channel.postMessage.mock.calls).toEqual([[{ type: 'session-changed' }]]);
    http.expectNone('/api/auth/me');
    http.verify();
  });

  it('keeps one verification across resume events arriving in separate browser tasks', async () => {
    const { auth, http } = signedIn();
    const owner = auth.user();
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    const previousCheck = http.expectOne('/api/auth/me');
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    window.dispatchEvent(new Event('focus'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(previousCheck.cancelled).toBe(false);
    http.expectNone('/api/auth/me');
    expect(auth.user()).toBe(owner);
    previousCheck.flush(null, { status: 401, statusText: 'Unauthorized' });
    expect(auth.user()).toBeNull();
    http.verify();
  });

  it('checks a later return to the tab after the previous verification completed', async () => {
    const { auth, http } = signedIn();
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    me(http);

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      http.expectNone('/api/auth/me');
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();

      http.expectOne('/api/auth/me').flush(null, { status: 401, statusText: 'Unauthorized' });
      expect(auth.user()).toBeNull();
      http.verify();
    } finally {
      visibility.mockRestore();
    }
  });

  it('ignores a companion focus event after a completed visibility check until the next activation', async () => {
    const { auth, http } = signedIn();
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    me(http);

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    window.dispatchEvent(new Event('focus'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    http.expectNone('/api/auth/me');
    expect(auth.user()?.id).toBe(1);

    window.dispatchEvent(new Event('blur'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    me(http);
    http.verify();
  });

  it('does not interrupt the initial session check when a focus event arrives', async () => {
    const { auth, http } = setup();
    auth.initialize().subscribe();
    const initialCheck = http.expectOne('/api/auth/me');

    window.dispatchEvent(new Event('focus'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(initialCheck.cancelled).toBe(false);
    http.expectNone('/api/auth/me');
    initialCheck.flush(
      { id: 1, login: 'demo-a' },
      { headers: { Date: new Date(1000).toUTCString(), 'X-Session-Expires-At': '61000' } },
    );
    expect(auth.user()?.id).toBe(1);
    http.verify();
  });

  it('does not interrupt a changed-session check when a focus event arrives', async () => {
    const { auth, http, channel } = signedIn();
    channel.receive();
    const changedCheck = http.expectOne('/api/auth/me');

    window.dispatchEvent(new Event('focus'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(changedCheck.cancelled).toBe(false);
    http.expectNone('/api/auth/me');
    changedCheck.flush(
      { id: 2, login: 'demo-b' },
      { headers: { Date: new Date(1000).toUTCString(), 'X-Session-Expires-At': '61000' } },
    );
    expect(auth.user()?.id).toBe(2);
    http.verify();
  });

  it('cancels an already-running focus check before an explicit new login', async () => {
    const { auth, http } = signedIn();
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    const previousCheck = http.expectOne('/api/auth/me');

    auth.login('demo-b', 'example-password').subscribe();
    expect(previousCheck.cancelled).toBe(true);
    http.expectOne('/api/auth/csrf').flush({ token: 'login-token', userId: 1 });
    http
      .expectOne('/api/auth/login')
      .flush(
        { id: 2, login: 'demo-b' },
        { headers: { Date: new Date(1000).toUTCString(), 'X-Session-Expires-At': '61000' } },
      );
    expect(auth.user()?.id).toBe(2);
    http.verify();
  });

  it('defers focus verification until a delayed local login settles and broadcasts its result', async () => {
    const { auth, http, channel } = signedIn();
    const completed = vi.fn();
    auth.login('demo-b', 'example-password').subscribe(completed);
    http.expectOne('/api/auth/csrf').flush({ token: 'login-token', userId: 1 });
    const login = http.expectOne('/api/auth/login');
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(login.cancelled).toBe(false);
    http.expectNone('/api/auth/me');
    login.flush(
      { id: 2, login: 'demo-b' },
      { headers: { Date: new Date(1000).toUTCString(), 'X-Session-Expires-At': '61000' } },
    );
    expect(completed).toHaveBeenCalledOnce();
    expect(channel.postMessage.mock.calls).toEqual([[{ type: 'session-changed' }]]);
    await Promise.resolve();
    me(http, 2);
    expect(auth.user()?.id).toBe(2);
    http.verify();
  });

  it('defers resume verification until a local logout settles', async () => {
    const { auth, http, channel } = signedIn();
    auth.logout().subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'logout-token', userId: 1 });
    const logout = http.expectOne('/api/auth/logout');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await Promise.resolve();
    expect(logout.cancelled).toBe(false);
    http.expectNone('/api/auth/me');
    logout.flush(null, { status: 204, statusText: 'No Content' });
    expect(channel.postMessage.mock.calls).toEqual([[{ type: 'session-changed' }]]);
    await Promise.resolve();
    http.expectOne('/api/auth/me').flush(null, { status: 401, statusText: 'Unauthorized' });
    expect(auth.user()).toBeNull();
    http.verify();
  });

  it('cancels old login, logout and CSRF responses when another tab changes the session', () => {
    const { auth, http, client, channel } = signedIn();
    auth.login('demo-a', 'example-password').subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'old-login-token', userId: 1 });
    const oldLogin = http.expectOne('/api/auth/login');
    channel.receive();
    expect(oldLogin.cancelled).toBe(true);
    me(http, 2);
    auth.logout().subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'old-logout-token', userId: 2 });
    const oldLogout = http.expectOne('/api/auth/logout');
    channel.receive();
    expect(oldLogout.cancelled).toBe(true);
    me(http);
    client.post('/api/orders', {}).subscribe();
    const oldCsrf = http.expectOne('/api/auth/csrf');
    channel.receive();
    expect(oldCsrf.cancelled).toBe(true);
    me(http, 2);
    expect(auth.user()?.id).toBe(2);
    expect(channel.postMessage).not.toHaveBeenCalled();
    http.expectNone('/api/orders');
    http.verify();
  });

  it('ignores stale unauthorized responses and stale token invalidation after a new context', () => {
    const { auth, http, client, channel } = signedIn();
    const oldGeneration = auth.generation;
    client.get('/api/orders').subscribe();
    const oldRead = http.expectOne('/api/orders');
    channel.receive();
    me(http, 2);
    expect(oldRead.cancelled).toBe(true);
    expect(() => oldRead.flush(null, { status: 401, statusText: 'Unauthorized' })).toThrow(
      /cancelled/i,
    );
    auth.csrf(2).subscribe();
    http.expectOne('/api/auth/csrf').flush({ token: 'new-token', userId: 2 });
    auth.expire(oldGeneration);
    auth.invalidateCsrf(oldGeneration);
    expect(auth.user()?.id).toBe(2);
    client.post('/api/orders', {}).subscribe();
    const write = http.expectOne('/api/orders');
    expect(write.request.headers.get('X-CSRF-Token')).toBe('new-token');
    write.flush({});
    http.expectNone('/api/auth/csrf');
    http.verify();
  });

  it('announces a current HTTP 401 once so other tabs can reverify', () => {
    const { auth, http, client, channel } = signedIn();
    client.get('/api/orders').subscribe();
    http.expectOne('/api/orders').flush(null, { status: 401, statusText: 'Unauthorized' });
    expect(auth.user()).toBeNull();
    expect(channel.postMessage.mock.calls).toEqual([[{ type: 'session-changed' }]]);
    http.verify();
  });

  it('ignores invalid channel payloads', () => {
    const { auth, http, channel } = signedIn();
    for (const data of [
      null,
      'session-changed',
      {},
      { type: 'other' },
      { type: 'session-changed', user: 2 },
    ]) {
      channel.receive(data);
    }
    expect(auth.user()?.id).toBe(1);
    http.expectNone('/api/auth/me');
    http.verify();
  });

  it('preserves the initial hydration snapshot but discards it before verifying another tab', () => {
    const { auth, http } = setup();
    const state = TestBed.inject(TransferState);
    state.set(authStateKey, { user: { id: 1, login: 'demo-a' }, remainingMs: 60_000 });
    state.set(ordersStateKey, { orders: [] });
    auth.initialize().subscribe();
    expect(auth.user()?.id).toBe(1);
    expect(state.hasKey(ordersStateKey)).toBe(true);
    http.expectNone('/api/auth/me');
    Channel.instances[0].receive();
    expect(state.hasKey(ordersStateKey)).toBe(false);
    me(http, 2);
    expect(auth.user()?.id).toBe(2);
    http.verify();
  });

  it('discards both unconsumed SSR entries when a hint arrives before initialization', () => {
    const { auth, http } = setup();
    const state = TestBed.inject(TransferState);
    state.set(authStateKey, { user: { id: 1, login: 'demo-a' }, remainingMs: 60_000 });
    state.set(ordersStateKey, { orders: [] });
    Channel.instances[0].receive();
    const obsoleteCheck = http.expectOne('/api/auth/me');
    expect(state.hasKey(authStateKey)).toBe(false);
    expect(state.hasKey(ordersStateKey)).toBe(false);
    auth.initialize().subscribe();
    expect(obsoleteCheck.cancelled).toBe(true);
    me(http, 2);
    expect(auth.user()?.id).toBe(2);
    http.verify();
  });

  it('closes the channel and removes message and browser listeners on destruction', async () => {
    const { auth, http, channel } = signedIn();
    const generation = auth.generation;
    TestBed.resetTestingModule();
    expect(channel.close).toHaveBeenCalledOnce();
    expect(channel.removeEventListener).toHaveBeenCalledWith('message', expect.any(Function));
    expect(channel.listeners.size).toBe(0);
    channel.receive();
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await Promise.resolve();
    expect(auth.generation).toBe(generation);
    http.verify();
  });

  it('reverifies on visible resume and BFCache restoration, coalescing simultaneous events', async () => {
    const { auth, http, channel } = signedIn();
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(auth.user()?.id).toBe(1);
    me(http, 2);
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await Promise.resolve();
    me(http, 2);
    expect(auth.user()?.id).toBe(2);
    expect(channel.postMessage).not.toHaveBeenCalled();
    http.verify();
  });

  it.each([
    undefined,
    class {
      constructor() {
        throw new Error('disabled');
      }
    },
  ])(
    'keeps normal HTTP and focus handling when BroadcastChannel is unavailable',
    async (implementation) => {
      vi.stubGlobal('BroadcastChannel', implementation);
      const { auth, http } = setup();
      auth.initialize().subscribe();
      me(http);
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      http.expectOne('/api/auth/me').flush(null, { status: 401, statusText: 'Unauthorized' });
      expect(auth.user()).toBeNull();
      auth.expire();
      http.verify();
    },
  );
});
