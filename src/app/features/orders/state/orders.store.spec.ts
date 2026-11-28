import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { DOCUMENT, PLATFORM_ID } from '@angular/core';
import { Subject } from 'rxjs';
import { ApiErrorCode } from '../../../../../api/contracts/api-error-code';
import { ORDERS_DATA_CONFIG, ordersDataConfig } from '../data/orders-data.config';
import { QuotesService } from '../data/quotes.service';
import {
  AddOrderResult,
  CloseOrdersResult,
  NewOrder,
  Order,
  OrdersData,
} from '../models/order.models';
import { isOrder } from '../data/order.guards';
import { FakeSocket, testData } from '../testing/fixtures';
import { QUOTE_SOCKET_FACTORY } from '../data/quote-socket';
import { ORDERS_CHANNEL_FACTORY } from '../data/orders-channel';
import { FakeOrdersChannelSocket } from '../testing/orders-channel.fake';
import { OrdersStore } from './orders.store';
import {
  legacyOrderKey,
  legacyClosuresKey,
  pendingOrderKey,
  pendingClosuresKey,
} from './pending-storage';
import {
  testAuth,
  PENDING_ORDER_STORAGE_KEY,
  PENDING_CLOSURES_STORAGE_KEY,
} from '../testing/fixtures';

describe('OrdersStore', () => {
  let store: OrdersStore;
  let http: HttpTestingController;
  let sockets: FakeSocket[];
  let authChanges: Subject<void>;
  let owner: number;
  let orderSocket: FakeOrdersChannelSocket;
  const input: NewOrder = {
    symbol: 'BTCUSD',
    side: 'BUY',
    size: 0.05,
  };

  beforeEach(() => {
    sessionStorage.removeItem(PENDING_ORDER_STORAGE_KEY);
    sessionStorage.removeItem(PENDING_CLOSURES_STORAGE_KEY);
    sessionStorage.removeItem(legacyOrderKey);
    sessionStorage.removeItem(legacyClosuresKey);
    configureStore();
  });
  afterEach(() => {
    http.verify();
    sessionStorage.removeItem(PENDING_ORDER_STORAGE_KEY);
    sessionStorage.removeItem(PENDING_CLOSURES_STORAGE_KEY);
    sessionStorage.removeItem(legacyOrderKey);
    sessionStorage.removeItem(legacyClosuresKey);
  });

  function configureStore(): void {
    sockets = [];
    orderSocket = new FakeOrdersChannelSocket();
    authChanges = new Subject<void>();
    owner = 1;
    const createSocket = () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    };
    TestBed.configureTestingModule({
      providers: [
        {
          ...testAuth,
          useValue: {
            ...testAuth.useValue,
            changes: authChanges,
            user: () => ({ id: owner, login: owner === 1 ? 'demo-a' : 'demo-b' }),
          },
        },
        provideHttpClient(),
        provideHttpClientTesting(),
        OrdersStore,
        QuotesService,
        { provide: ORDERS_DATA_CONFIG, useValue: ordersDataConfig },
        { provide: QUOTE_SOCKET_FACTORY, useValue: createSocket },
        { provide: ORDERS_CHANNEL_FACTORY, useValue: () => orderSocket },
      ],
    });
    store = TestBed.inject(OrdersStore);
    http = TestBed.inject(HttpTestingController);
  }

  function load(data: OrdersData = testData): FakeSocket {
    store.load();
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders?status=open`)
      .flush({ data: data.orders });
    http.expectOne(`${ordersDataConfig.apiBaseUrl}/instruments`).flush(data.instruments);
    http.expectOne(`${ordersDataConfig.apiBaseUrl}/contract-types`).flush(data.contracts);
    TestBed.tick();
    sockets[0].open();
    return sockets[0];
  }

  function add(order: NewOrder = input): AddOrderResult[] {
    const results: AddOrderResult[] = [];
    store.addOrder(order).subscribe((result) => results.push(result));
    return results;
  }

  function refresh(orders: readonly Order[]): void {
    const open = http.expectOne({
      method: 'GET',
      url: `${ordersDataConfig.apiBaseUrl}/orders?status=open`,
    });
    expect(open.request.transferCache).toBe(false);
    open.flush({ data: orders });
  }

  function refreshCreated(order: unknown): void {
    if (!isOrder(order)) return;
    refresh([...store.orders().filter((item) => item.id !== order.id), order]);
  }

  function changed(index: number): void {
    orderSocket.emit('orders.changed', {
      schemaVersion: 1,
      eventId: '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
      occurredAt: '2026-11-26T12:00:00.000Z',
    });
  }

  describe('controlled synchronization regressions', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(TestBed.inject(DOCUMENT), 'visibilityState', 'get').mockReturnValue('visible');
    });
    afterEach(() => {
      TestBed.resetTestingModule();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    function failStartup(): void {
      store.load();
      const orders = http.expectOne('/api/orders?status=open');
      http.expectOne('/api/instruments').flush(testData.instruments);
      http.expectOne('/api/contract-types').flush(testData.contracts);
      orders.flush({}, { status: 500, statusText: 'Unavailable' });
      expect(store.status()).toBe('error');
    }

    it('executes GET at fixed deadlines throughout a continuous stream of hints', () => {
      load();
      store.startSynchronization();
      orderSocket.emit('connect');
      for (let window = 0; window < 5; ++window) {
        for (let tick = 0; tick < 4; ++tick) {
          changed(window * 4 + tick);
          vi.advanceTimersByTime(10);
          if (tick < 3) http.expectNone('/api/orders?status=open');
        }
        refresh(window === 4 ? [] : testData.orders);
      }
      expect(store.orders()).toEqual([]);
      vi.advanceTimersByTime(40);
      http.expectNone('/api/orders?status=open');
    });

    it('refreshes a single event and never overlaps reads when more events arrive', () => {
      load();
      store.startSynchronization();
      orderSocket.emit('connect');
      vi.advanceTimersByTime(40);
      refresh(testData.orders);
      changed(1);
      vi.advanceTimersByTime(40);
      const active = http.expectOne('/api/orders?status=open');
      for (let i = 2; i < 40; ++i) {
        changed(i);
        vi.advanceTimersByTime(10);
        http.expectNone('/api/orders?status=open');
      }
      active.flush({ data: testData.orders });
      vi.advanceTimersByTime(39);
      http.expectNone('/api/orders?status=open');
      vi.advanceTimersByTime(1);
      refresh([]);
      changed(39);
      vi.advanceTimersByTime(40);
      http.expectNone('/api/orders?status=open');
      expect(store.orders()).toEqual([]);
    });

    it.each(['connect', 'periodic', 'resume'])(
      'recovers a failed initial GET with fresh dictionaries on %s',
      (trigger) => {
        failStartup();
        store.startSynchronization();
        if (trigger === 'connect') orderSocket.emit('connect');
        if (trigger === 'periodic') vi.advanceTimersByTime(60_000);
        if (trigger === 'resume')
          TestBed.inject(DOCUMENT).dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(40);
        expect(store.status()).toBe('loading');
        const orders = http.expectOne('/api/orders?status=open');
        const instruments = http.expectOne('/api/instruments');
        const contracts = http.expectOne('/api/contract-types');
        for (const request of [orders, instruments, contracts])
          expect(request.request.transferCache).toBe(false);
        orders.flush({ data: testData.orders });
        instruments.flush(testData.instruments);
        expect(store.status()).toBe('loading');
        expect(store.orders()).toEqual([]);
        contracts.flush(testData.contracts);
        expect(store.status()).toBe('ready');
        expect(store.error()).toBeNull();
        expect(store.orders()).toEqual(testData.orders);
        expect(store.contractSizes().size).toBeGreaterThan(0);
        vi.advanceTimersByTime(1_000);
        http.expectNone(() => true);
      },
    );

    it('retains an initialization hint until the active startup GET has failed', () => {
      store.load();
      const orders = http.expectOne('/api/orders?status=open');
      http.expectOne('/api/instruments').flush(testData.instruments);
      http.expectOne('/api/contract-types').flush(testData.contracts);
      store.startSynchronization();
      orderSocket.emit('connect');
      vi.advanceTimersByTime(100);
      http.expectNone('/api/orders?status=open');
      orders.flush({}, { status: 500, statusText: 'Unavailable' });
      vi.advanceTimersByTime(40);
      load();
      expect(store.status()).toBe('ready');
    });

    it('keeps error state after dictionary failures without automatic HTTP retry loops', () => {
      failStartup();
      store.startSynchronization();
      orderSocket.emit('connect');
      vi.advanceTimersByTime(40);
      http.expectOne('/api/orders?status=open').flush({ data: testData.orders });
      http.expectOne('/api/instruments').flush(testData.instruments);
      http.expectOne('/api/contract-types').flush({}, { status: 503, statusText: 'Unavailable' });
      expect(store.status()).toBe('error');
      expect(store.orders()).toEqual([]);
      vi.advanceTimersByTime(59_000);
      http.expectNone(() => true);
      expect(store.synchronizationError()).toBe(true);
    });

    it('cancels an old account window and invalidates its in-flight recovery', () => {
      failStartup();
      store.startSynchronization();
      orderSocket.emit('connect');
      owner = 2;
      authChanges.next();
      vi.advanceTimersByTime(40);
      http.expectNone(() => true);
      expect(vi.getTimerCount()).toBe(0);
      const next = TestBed.runInInjectionContext(() => new OrdersStore());
      next.startSynchronization();
      orderSocket.emit('connect');
      vi.advanceTimersByTime(40);
      const orders = http.expectOne('/api/orders?status=open');
      const instruments = http.expectOne('/api/instruments');
      const contracts = http.expectOne('/api/contract-types');
      authChanges.next();
      expect([orders, instruments, contracts].every((request) => request.cancelled)).toBe(true);
      expect(next.status()).toBe('idle');
      expect(store.orders()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('coalesces first-connect, duplicate and burst hints and queues changes during the read', () => {
    vi.useFakeTimers();
    try {
      load();
      store.startSynchronization();
      orderSocket.emit('connect');
      changed(1);
      changed(1);
      changed(2);
      http.expectNone('/api/orders?status=open');
      vi.advanceTimersByTime(40);
      const first = http.expectOne('/api/orders?status=open');
      expect(first.request.transferCache).toBe(false);
      changed(3);
      changed(4);
      changed(4);
      vi.advanceTimersByTime(40);
      http.expectNone('/api/orders?status=open');
      first.flush({ data: testData.orders });
      vi.advanceTimersByTime(40);
      refresh([]);
      expect(store.orders()).toEqual([]);
      expect(store.groups()).toEqual([]);
      changed(4);
      vi.advanceTimersByTime(40);
      http.expectNone('/api/orders?status=open');
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('retains an uncertain HTTP operation when a websocket hint updates its list', () => {
    vi.useFakeTimers();
    try {
      load().quote();
      const result = add();
      const post = http.expectOne({ method: 'POST', url: '/api/orders' });
      const pending = sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY);
      store.startSynchronization();
      orderSocket.emit('connect');
      changed(1);
      vi.advanceTimersByTime(40);
      const created = { ...input, id: 91, openPrice: 110, openTime: 1750444222000, swap: 0 };
      refresh([...testData.orders, created]);
      expect(store.orders().some(({ id }) => id === 91)).toBe(true);
      expect(result).toEqual([]);
      expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBe(pending);
      post.error(new ProgressEvent('error'));
      expect(store.pendingOrder()).not.toBeNull();
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('coalesces manual retry with connection hints after a failed synchronization', () => {
    vi.useFakeTimers();
    try {
      load();
      store.startSynchronization();
      orderSocket.emit('connect');
      vi.advanceTimersByTime(40);
      http
        .expectOne('/api/orders?status=open')
        .flush({}, { status: 503, statusText: 'Unavailable' });
      expect(store.synchronizationError()).toBe(true);
      store.retrySynchronization();
      changed(1);
      vi.advanceTimersByTime(40);
      refresh([]);
      expect(store.synchronizationError()).toBe(false);
      expect(store.orders()).toEqual([]);
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  function closeOrders(
    ids: readonly number[],
    action: () => import('rxjs').Observable<CloseOrdersResult>,
  ): CloseOrdersResult {
    const previous = store.orders();
    for (const order of previous.filter((item) => ids.includes(item.id))) {
      if (store.quoteFreshness().get(order.symbol) !== 'current')
        sockets.at(-1)!.quote(order.symbol);
    }
    let result: CloseOrdersResult = { ids: [] };
    action().subscribe((value) => (result = value));
    if (!ids.length) return result;
    for (const order of previous.filter((item) => ids.includes(item.id))) {
      const request = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders/${order.id}/close`);
      const row = {
        ...order,
        closePrice: request.request.body.closePrice,
        closeTime: 1750444333000,
      };
      request.flush({ data: row }, { status: 201, statusText: 'Created' });
    }
    refresh(previous.filter((order) => !ids.includes(order.id)));
    return result;
  }

  function close(id: number): readonly number[] {
    if (!store.orders().some((order) => order.id === id)) return [];
    return closeOrders([id], () => store.closeOrder(id)).ids;
  }

  function closeSymbol(symbol: string): readonly number[] {
    const ids = store
      .orders()
      .filter((order) => order.symbol === symbol)
      .map((order) => order.id);
    return closeOrders(ids, () => store.closeGroup(symbol)).ids;
  }

  function confirm(id = 21, openPrice = 110): void {
    http
      .expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` })
      .flush(
        { data: { ...input, id, openPrice, openTime: 1750444222000, swap: 0 } },
        { status: 201, statusText: 'Created' },
      );
    refreshCreated({ data: { ...input, id, openPrice, openTime: 1750444222000, swap: 0 } }.data);
  }

  it('loads only once, derives groups and preserves initial symbol ordering', () => {
    const socket = load();
    store.load();
    socket.quote();
    expect(store.status()).toBe('ready');
    expect(store.symbols()).toEqual(['BTCUSD', 'EURUSD']);
    expect(store.groups()[0]).toMatchObject({ count: 2, profit: 300 });
    expect(store.groups()[1].profit).toBeNull();
    expect(sockets).toHaveLength(1);
  });

  it('immediately clears private read models and detaches quote subscriptions on auth invalidation', () => {
    const socket = load();
    socket.quote();
    store.selectFormSymbol('BTCUSD');
    const pending = {
      key: '28d0f7ed-7330-44c4-8b0e-83c29a43e3c2',
      request: { ...input, openPrice: 111 },
    };
    const closures = [{ orderId: 10, key: pending.key, closePrice: 112 }];
    sessionStorage.setItem(PENDING_ORDER_STORAGE_KEY, JSON.stringify(pending));
    sessionStorage.setItem(PENDING_CLOSURES_STORAGE_KEY, JSON.stringify(closures));
    store.restorePendingOrder();
    store.restorePendingClosures();
    expect(store.groups()).not.toEqual([]);

    authChanges.next();

    expect(store.orders()).toEqual([]);
    expect(store.groups()).toEqual([]);
    expect(store.pendingOrder()).toBeNull();
    expect(store.pendingClosures()).toEqual([]);
    expect(store.recoverableClosures()).toEqual([]);
    expect(store.legacyPending()).toBeNull();
    expect(store.hasLegacyClosures()).toBe(false);
    expect(store.symbols()).toEqual([]);
    expect(store.contractSizes().size).toBe(0);
    expect(store.selectedSymbol()).toBeNull();
    expect(store.selectedPrice()).toBeNull();
    expect(store.status()).toBe('idle');
    expect(socket.sent.at(-1)).toEqual({
      p: '/subscribe/removelist',
      d: ['BTCUSD', 'EURUSD'],
    });
    expect(JSON.parse(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)!)).toEqual(pending);
    expect(JSON.parse(sessionStorage.getItem(PENDING_CLOSURES_STORAGE_KEY)!)).toEqual(closures);
    TestBed.tick();
    expect(socket.sent.at(-1)?.p).toBe('/subscribe/removelist');
  });

  it('cancels the previous context load before late responses can restore its data', () => {
    store.load();
    const requests = http.match(() => true);
    authChanges.next();

    expect(requests).toHaveLength(3);
    expect(requests.every((request) => request.cancelled)).toBe(true);
    expect(() => requests[0].flush({ data: testData.orders })).toThrow();
    expect(store.orders()).toEqual([]);
    expect(store.groups()).toEqual([]);
    store.load();
    store.selectFormSymbol('BTCUSD');
    expect(store.selectedSymbol()).toBeNull();
    http.expectNone(() => true);
  });

  it('retains an uncertain write for its owner, blocks old deferred actions and restores only that owner', () => {
    load().quote();
    const deferred = store.closeOrder(10);
    const results = add();
    const write = http.expectOne({ method: 'POST', url: '/api/orders' });
    const stored = sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY);
    expect(stored).not.toBeNull();

    owner = 2;
    authChanges.next();

    expect(write.cancelled).toBe(true);
    expect(results).toEqual([]);
    expect(store.saving()).toBe(false);
    deferred.subscribe(() => {
      throw new Error('The old context must not emit an action result');
    });
    store.addOrder(input).subscribe();
    expect(store.restorePendingOrder()).toBeNull();
    http.expectNone(() => true);
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBe(stored);

    const otherStore = TestBed.runInInjectionContext(() => new OrdersStore());
    expect(otherStore.restorePendingOrder()).toBeNull();
    expect(otherStore.pendingOrder()).toBeNull();
    owner = 1;
    authChanges.next();
    const returningStore = TestBed.runInInjectionContext(() => new OrdersStore());
    expect(returningStore.restorePendingOrder()).toEqual(JSON.parse(stored!).request);
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBe(stored);
    http.expectNone(() => true);
  });

  it('retries a failed load and supports an initially empty source', () => {
    store.load();
    const requests = http.match(() => true);
    requests[0].flush(null, { status: 500, statusText: 'Failure' });
    expect(store.status()).toBe('error');
    expect(store.error()).toContain('Nie udało');
    load({ orders: [], instruments: [], contracts: [] });
    expect(store.status()).toBe('ready');
    expect(store.groups()).toEqual([]);
    expect(store.symbols()).toEqual([]);
  });

  it('allows the first order for an instrument without existing positions', () => {
    const socket = load({ ...testData, orders: [] });
    expect(store.symbols()).toEqual(['BTCUSD', 'EURUSD']);
    store.selectFormSymbol('BTCUSD');
    TestBed.tick();
    socket.quote();
    const results = add();
    expect(store.orders()).toEqual([]);
    confirm();
    expect(results[0]).toHaveProperty('order');
    expect(store.orders()).toHaveLength(1);
  });

  it('closes individual orders and groups, recalculates totals and returns IDs in source order', () => {
    const socket = load();
    socket.quote();
    expect(close(10)).toEqual([10]);
    TestBed.tick();
    expect(store.groups().find((group) => group.symbol === 'BTCUSD')).toMatchObject({
      count: 1,
      size: 1,
      openPrice: 120,
      profit: 100,
    });
    expect(socket.sent).toHaveLength(1);
    expect(closeSymbol('BTCUSD')).toEqual([20]);
    TestBed.tick();
    expect(socket.sent.at(-1)).toEqual({ p: '/subscribe/removelist', d: ['BTCUSD'] });
    expect(close(999)).toEqual([]);
    expect(store.symbols()).toEqual(['BTCUSD', 'EURUSD']);
  });

  it('persists the close snapshot before HTTP and removes the row after confirmation and a fresh read', () => {
    load().quote('BTCUSD', 111);
    const results: CloseOrdersResult[] = [];
    store.closeOrder(10).subscribe((result) => results.push(result));
    const request = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`);
    const pending = store.pendingClosures()[0];
    expect(pending).toEqual({
      orderId: 10,
      key: request.request.headers.get('Idempotency-Key'),
      closePrice: 111,
    });
    expect(JSON.parse(sessionStorage.getItem(PENDING_CLOSURES_STORAGE_KEY)!)).toEqual([pending]);
    expect(store.orders()).toHaveLength(3);
    expect(store.closing()).toBe(true);
    const closed = { ...testData.orders[0], closePrice: 111, closeTime: 1750444333000 };
    request.flush({ data: closed }, { status: 201, statusText: 'Created' });
    expect(store.orders()).toHaveLength(3);
    expect(results).toEqual([]);
    refresh(testData.orders.filter((order) => order.id !== 10));
    expect(results).toEqual([{ ids: [10] }]);
    expect(store.orders()).toHaveLength(2);
    expect(store.groups()[0].count).toBe(1);
    expect(store.closing()).toBe(false);
    expect(store.pendingClosures()).toEqual([]);
    expect(sessionStorage.getItem(PENDING_CLOSURES_STORAGE_KEY)).toBeNull();
  });

  it('restores an uncertain close even when the row is absent and reuses the snapshot after a missing result', () => {
    load().quote('BTCUSD', 111);
    add();
    const create = http.expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
    create.error(new ProgressEvent('error'));
    const creation = sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY);
    store.closeOrder(10).subscribe();
    const first = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`);
    const pending = store.pendingClosures()[0];
    first.error(new ProgressEvent('timeout'));
    http.verify();
    TestBed.resetTestingModule();
    configureStore();
    const remaining = testData.orders.filter(({ id }) => id !== 10);
    load({ ...testData, orders: remaining }).quote('BTCUSD', 999);
    expect(store.pendingClosures()).toEqual([]);
    store.restorePendingClosures();
    expect(store.recoverableClosures()).toEqual([pending]);
    expect(store.orders()).toEqual(remaining);
    const results: CloseOrdersResult[] = [];
    store.resolveClosure(10).subscribe((value) => results.push(value));
    const lookup = http.expectOne(
      `${ordersDataConfig.apiBaseUrl}/orders/10/close/operations/${pending.key}`,
    );
    expect(lookup.request.transferCache).toBe(false);
    lookup.flush({}, { status: 404, statusText: 'Not Found' });
    expect(results).toEqual([{ ids: [], error: 'operation-not-found' }]);
    expect(store.pendingClosures()).toEqual([pending]);
    store.closeOrder(10).subscribe();
    const retry = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`);
    expect(retry.request.headers.get('Idempotency-Key')).toBe(pending.key);
    expect(retry.request.body).toEqual({ closePrice: 111 });
    const closed = { ...testData.orders[0], closePrice: 111, closeTime: 1750444333000 };
    retry.flush({ data: closed }, { status: 201, statusText: 'Created' });
    refresh(remaining);
    expect(store.pendingClosures()).toEqual([]);
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBe(creation);
  });

  it('recovers a committed close by key even when the refreshed open set no longer contains it', () => {
    const pending = { orderId: 10, key: '28d0f7ed-7330-44c4-8b0e-83c29a43e3c2', closePrice: 111 };
    const closed = { ...testData.orders[0], closePrice: 111, closeTime: 1750444333000 };
    load({ ...testData, orders: testData.orders.filter((order) => order.id !== 10) });
    sessionStorage.setItem(PENDING_CLOSURES_STORAGE_KEY, JSON.stringify([pending]));
    store.restorePendingClosures();
    const results: CloseOrdersResult[] = [];
    store.resolveClosure(10).subscribe((result) => results.push(result));
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close/operations/${pending.key}`)
      .flush({ data: closed });
    refresh(testData.orders.filter((order) => order.id !== 10));
    expect(results).toEqual([{ ids: [10] }]);
    expect(store.pendingClosures()).toEqual([]);
    http.expectNone((request) => request.method === 'POST');
  });

  it('refreshes an already-closed conflict and retains a confirmed attempt until a consistent read', () => {
    load().quote();
    const results: CloseOrdersResult[] = [];
    store.closeOrder(10).subscribe((result) => results.push(result));
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`)
      .flush({ code: ApiErrorCode.OrderAlreadyClosed }, { status: 409, statusText: 'Conflict' });
    refresh(testData.orders.filter((order) => order.id !== 10));
    expect(results).toEqual([{ ids: [], error: 'already-closed' }]);
    expect(store.pendingClosures()).toEqual([]);
    store.closeOrder(20).subscribe((result) => results.push(result));
    const confirmed = { ...testData.orders[2], closePrice: 110, closeTime: 1750444333000 };
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/20/close`)
      .flush({ data: confirmed }, { status: 201, statusText: 'Created' });
    const stored = sessionStorage.getItem(PENDING_CLOSURES_STORAGE_KEY);
    // A valid HTTP response can still include the closed order.
    refresh(store.orders());
    expect(results.at(-1)).toEqual({ ids: [], error: 'refresh-failed' });
    expect(store.closeRefreshRequired()).toBe(true);
    expect(store.recoverableClosures()).toEqual([]);
    expect(sessionStorage.getItem(PENDING_CLOSURES_STORAGE_KEY)).toBe(stored);

    store.retryCloseRefresh().subscribe((result) => results.push(result));
    http.expectNone((request) => request.method === 'POST');
    refresh(store.orders().filter((order) => order.id !== 20));
    expect(results.at(-1)).toEqual({ ids: [20] });
    expect(store.closeRefreshRequired()).toBe(false);
    expect(sessionStorage.getItem(PENDING_CLOSURES_STORAGE_KEY)).toBeNull();
  });

  it.each([
    { status: 201, uncertainFirst: true },
    { status: 201, uncertainFirst: false },
    { status: 409, uncertainFirst: true },
    { status: 409, uncertainFirst: false },
  ])(
    'refreshes a mixed group once (status $status, uncertain response first $uncertainFirst)',
    ({ status, uncertainFirst }) => {
      load().quote('BTCUSD', 111);
      const results: CloseOrdersResult[] = [];
      store.closeGroup('BTCUSD').subscribe((result) => results.push(result));
      const uncertain = store.pendingClosures().find(({ orderId }) => orderId === 10)!;
      const uncertainRequest = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`);
      const knownRequest = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders/20/close`);
      const loseResponse = () => uncertainRequest.error(new ProgressEvent('timeout'));
      const confirmClosed = () => {
        if (status === 201) {
          const closed = { ...testData.orders[2], closePrice: 111, closeTime: 1750444333000 };
          knownRequest.flush({ data: closed }, { status: 201, statusText: 'Created' });
        } else {
          knownRequest.flush(
            { code: ApiErrorCode.OrderAlreadyClosed },
            { status: 409, statusText: 'Conflict' },
          );
        }
      };
      const [first, second] = uncertainFirst
        ? [loseResponse, confirmClosed]
        : [confirmClosed, loseResponse];
      first();
      http.expectNone(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);
      second();
      refresh(testData.orders.filter((order) => order.id !== 20));

      expect(results).toEqual([{ ids: status === 201 ? [20] : [], error: 'save-failed' }]);
      expect(store.orders().some((order) => order.id === 20)).toBe(false);
      expect(store.recoverableClosures()).toEqual([uncertain]);
      expect(JSON.parse(sessionStorage.getItem(PENDING_CLOSURES_STORAGE_KEY)!)).toEqual([
        uncertain,
      ]);
    },
  );

  it('queues a creation refresh after the close read and retains pending on failure', () => {
    load().quote();
    const results: CloseOrdersResult[] = [];
    store.closeOrder(10).subscribe((value) => {
      expect(store.orders().some((order) => order.id === 10)).toBe(false);
      results.push(value);
    });
    const closed = { ...testData.orders[0], closePrice: 110, closeTime: 1750444333000 };
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`)
      .flush({ data: closed }, { status: 201, statusText: 'Created' });
    const older = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);

    const creation = add();
    const created = { ...input, id: 91, openPrice: 110, openTime: 1750444222000, swap: 0 };
    http
      .expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` })
      .flush({ data: created }, { status: 201, statusText: 'Created' });
    http.expectNone(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);
    expect(results).toEqual([]);
    expect(store.pendingClosures()).toHaveLength(1);

    older.flush({ data: testData.orders.filter(({ id }) => id !== 10) });
    expect(results).toEqual([{ ids: [10] }]);
    expect(store.pendingClosures()).toEqual([]);
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders?status=open`)
      .flush({}, { status: 503, statusText: 'Unavailable' });
    expect(creation).toEqual([{ error: 'save-failed' }]);
    expect(store.pendingOrder()).not.toBeNull();
  });

  it('withholds close success for an inconsistent read and applies the queued snapshot', () => {
    load().quote();
    const results: CloseOrdersResult[] = [];
    store.closeOrder(10).subscribe((value) => results.push(value));
    const closed = { ...testData.orders[0], closePrice: 110, closeTime: 1750444333000 };
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`)
      .flush({ data: closed }, { status: 201, statusText: 'Created' });
    const older = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);

    const creation = add();
    const created = { ...input, id: 91, openPrice: 110, openTime: 1750444222000, swap: 0 };
    http
      .expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` })
      .flush({ data: created }, { status: 201, statusText: 'Created' });
    http.expectNone(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);
    older.flush({ data: testData.orders });
    refresh([...testData.orders.filter(({ id }) => id !== 10), created]);
    expect(creation).toEqual([{ order: created }]);
    expect(store.orders().map(({ id }) => id)).toEqual([11, 20, 91]);
    expect(results).toEqual([{ ids: [], error: 'refresh-failed' }]);
    expect(store.closeRefreshRequired()).toBe(true);

    store.retryCloseRefresh().subscribe((value) => results.push(value));
    refresh(store.orders().filter(({ id }) => id !== 10));
    expect(results.at(-1)).toEqual({ ids: [10] });
    expect(store.orders().map(({ id }) => id)).toEqual([11, 20, 91]);
  });

  it('requires a fresh quote only for a new closure and blocks duplicate clicks while saving', () => {
    const socket = load();
    const results: CloseOrdersResult[] = [];
    store.closeOrder(10).subscribe((result) => results.push(result));
    expect(results).toEqual([{ ids: [], error: 'stale-quote' }]);
    expect(store.pendingClosures()).toEqual([]);
    socket.quote();
    store.closeOrder(10).subscribe();
    store.closeOrder(10).subscribe((result) => results.push(result));
    expect(results.at(-1)).toEqual({ ids: [], error: 'saving' });
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`)
      .error(new ProgressEvent('error'));
  });

  it('never appends a historical creation replay that has already been closed', () => {
    load().quote('BTCUSD', 110);
    add();
    const first = http.expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
    first.error(new ProgressEvent('timeout'));
    const result = add();
    const historic = { ...input, id: 91, openPrice: 110, openTime: 1750444222000, swap: 0 };
    const retry = http.expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
    expect(retry.request.headers.get('Idempotency-Key')).toBe(
      first.request.headers.get('Idempotency-Key'),
    );
    expect(retry.request.body).toEqual(first.request.body);
    retry.flush({ data: historic }, { status: 201, statusText: 'Created' });
    refresh(testData.orders);
    expect(result).toEqual([{ order: historic }]);
    expect(store.orders()).toEqual(testData.orders);
    expect(store.pendingOrder()).toBeNull();
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
  });

  it('serializes a close refresh behind an older creation read so the final snapshot wins', () => {
    load().quote();
    add();
    const created = { ...input, id: 91, openPrice: 110, openTime: 1750444222000, swap: 0 };
    http
      .expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` })
      .flush({ data: created }, { status: 201, statusText: 'Created' });
    const older = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);
    store.closeOrder(10).subscribe();
    const closed = { ...testData.orders[0], closePrice: 110, closeTime: 1750444333000 };
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`)
      .flush({ data: closed }, { status: 201, statusText: 'Created' });
    http.expectNone(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);
    older.flush({ data: [...testData.orders, created] });
    refresh([...testData.orders.filter((order) => order.id !== 10), created]);
    expect(store.orders().some((order) => order.id === 10)).toBe(false);
  });

  it('cancels the authoritative refresh and retains creation identity when the page is destroyed', () => {
    load().quote();
    add();
    const created = { ...input, id: 91, openPrice: 110, openTime: 1750444222000, swap: 0 };
    http
      .expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` })
      .flush({ data: created }, { status: 201, statusText: 'Created' });
    const refresh = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);
    const stored = sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY);
    TestBed.resetTestingModule();
    expect(refresh.cancelled).toBe(true);
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBe(stored);
  });

  it('keeps the selected form symbol subscribed after closing a group', () => {
    const socket = load();
    store.selectFormSymbol('BTCUSD');
    expect(closeSymbol('BTCUSD')).toEqual([10, 20]);
    TestBed.tick();
    expect(socket.sent).toHaveLength(1);
    store.selectFormSymbol(null);
    TestBed.tick();
    expect(socket.sent.at(-1)).toEqual({ p: '/subscribe/removelist', d: ['BTCUSD'] });
  });

  it('reopens a deleted group only after a fresh resubscription quote', () => {
    const socket = load();
    socket.quote();
    closeSymbol('BTCUSD');
    closeSymbol('EURUSD');
    TestBed.tick();
    expect(store.groups()).toEqual([]);
    store.selectFormSymbol('BTCUSD');
    TestBed.tick();
    expect(socket.sent.at(-1)).toEqual({ p: '/subscribe/addlist', d: ['BTCUSD'] });
    expect(store.unavailablePriceReason()).toBe('awaiting-quote');
    expect(add()[0]).toHaveProperty('error');
    socket.quote('BTCUSD', 115);
    expect(store.unavailablePriceReason()).toBeNull();
    const results = add();
    expect(results).toEqual([]);
    confirm(21, 115);
    expect(results[0]).toHaveProperty('order');
    expect(store.groups()[0]).toMatchObject({
      symbol: 'BTCUSD',
      count: 1,
      openPrice: 115,
      profit: 0,
    });
  });

  it('takes the latest bid and waits for the server ID and opening time', () => {
    const socket = load();
    socket.quote('BTCUSD', 111);
    store.selectFormSymbol('BTCUSD');
    expect(store.selectedPrice()).toBe(111);
    socket.quote('BTCUSD', 112);
    const results = add();
    expect(store.orders()).toHaveLength(3);
    expect(store.saving()).toBe(true);
    const request = http.expectOne({
      method: 'POST',
      url: `${ordersDataConfig.apiBaseUrl}/orders`,
    });
    expect(request.request.body).toEqual({ ...input, openPrice: 112 });
    expect(add()).toEqual([{ error: 'saving' }]);
    request.flush(
      { data: { ...input, id: 91, openPrice: 112, openTime: 1750444222000, swap: 0 } },
      { status: 201, statusText: 'Created' },
    );
    refreshCreated(
      { data: { ...input, id: 91, openPrice: 112, openTime: 1750444222000, swap: 0 } }.data,
    );
    expect(results).toMatchObject([
      { order: { id: 91, openPrice: 112, openTime: 1750444222000, swap: 0 } },
    ]);
    expect(store.saving()).toBe(false);
    socket.quote('BTCUSD', 114);
    expect(store.orders().at(-1)?.openPrice).toBe(112);
    expect(store.groups()[0].orders.at(-1)?.profit).toBe(1);
    close(91);
    const next = add();
    confirm(120, 114);
    expect(next).toMatchObject([{ order: { id: 120 } }]);
  });

  it('does not append an unsafe API ID after the largest valid existing ID', () => {
    const initialOrder = { ...testData.orders[0], id: Number.MAX_SAFE_INTEGER };
    const socket = load({ ...testData, orders: [initialOrder] });
    socket.quote();
    const results = add();
    confirm(Number.MAX_SAFE_INTEGER + 1);
    expect(results).toEqual([{ error: 'save-failed' }]);
    expect(store.orders()).toEqual([initialOrder]);
    expect(store.saving()).toBe(false);
  });

  it.each(['network', 'timeout', 'server', 'malformed'] as const)(
    'reuses the stored key and original payload after an uncertain %s result',
    (failure) => {
      const socket = load();
      socket.quote('BTCUSD', 111);
      add();
      const first = http.expectOne({
        method: 'POST',
        url: `${ordersDataConfig.apiBaseUrl}/orders`,
      });
      const key = first.request.headers.get('Idempotency-Key');
      const body = first.request.body;
      expect(key).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.parse(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)!)).toEqual({
        key,
        request: body,
      });
      if (failure === 'network' || failure === 'timeout')
        first.error(new ProgressEvent(failure === 'timeout' ? 'timeout' : 'error'));
      else if (failure === 'server') first.flush({}, { status: 500, statusText: 'Failure' });
      else first.flush({}, { status: 201, statusText: 'Created' });
      socket.quote('BTCUSD', 222);
      socket.fail();
      add();
      const retry = http.expectOne({
        method: 'POST',
        url: `${ordersDataConfig.apiBaseUrl}/orders`,
      });
      expect(retry.request.headers.get('Idempotency-Key')).toBe(key);
      expect(retry.request.body).toEqual(body);
      retry.flush(
        { data: { ...body, id: 91, openTime: 1750444222000, swap: 0 } },
        { status: 201, statusText: 'Created' },
      );
      refreshCreated({ data: { ...body, id: 91, openTime: 1750444222000, swap: 0 } }.data);
      expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
    },
  );

  it('restores a browser attempt after a reload and deduplicates its already loaded order', () => {
    const pending = {
      key: '28d0f7ed-7330-44c4-8b0e-83c29a43e3c2',
      request: { ...input, openPrice: 111 },
    };
    const committed = { ...pending.request, id: 91, openTime: 1750444222000, swap: 0 };
    sessionStorage.setItem(PENDING_ORDER_STORAGE_KEY, JSON.stringify(pending));
    expect(store.restorePendingOrder()).toEqual(pending.request);
    load({ ...testData, orders: [...testData.orders, committed] });
    add();
    const retry = http.expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
    expect(retry.request.headers.get('Idempotency-Key')).toBe(pending.key);
    expect(retry.request.body).toEqual(pending.request);
    retry.flush({ data: committed }, { status: 201, statusText: 'Created' });
    refreshCreated({ data: committed }.data);
    expect(store.orders()).toEqual([...testData.orders, committed]);
    expect(store.pendingOrder()).toBeNull();
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
  });

  it('preserves an uncertain snapshot when edited input tries to replace it', () => {
    const socket = load();
    socket.quote('BTCUSD', 111);
    add();
    const first = http.expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
    const key = first.request.headers.get('Idempotency-Key');
    const body = first.request.body;
    first.error(new ProgressEvent('error'));
    const stored = sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY);

    for (const changed of [
      { ...input, size: 0.125 },
      { ...input, symbol: 'EURUSD' },
      { ...input, side: 'SELL' as const },
    ]) {
      expect(add(changed)).toEqual([{ error: 'invalid-input' }]);
      http.expectNone({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
      expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBe(stored);
      expect(store.pendingOrder()).toEqual(body);
    }
    socket.quote('BTCUSD', 222);
    socket.fail();
    add();
    const retry = http.expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
    expect(retry.request.headers.get('Idempotency-Key')).toBe(key);
    expect(retry.request.body).toEqual(body);
    retry.flush(
      { data: { ...body, id: 91, openTime: 1750444222000, swap: 0 } },
      { status: 201, statusText: 'Created' },
    );
    refreshCreated({ data: { ...body, id: 91, openTime: 1750444222000, swap: 0 } }.data);
    expect(store.pendingOrder()).toBeNull();
  });

  it('uses a new key for a new operation with identical input after success', () => {
    const socket = load();
    socket.quote('BTCUSD', 111);
    add();
    const first = http.expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
    const firstKey = first.request.headers.get('Idempotency-Key');
    first.flush(
      { data: { ...first.request.body, id: 91, openTime: 1750444222000, swap: 0 } },
      { status: 201, statusText: 'Created' },
    );
    refreshCreated(
      { data: { ...first.request.body, id: 91, openTime: 1750444222000, swap: 0 } }.data,
    );
    add();
    const next = http.expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` });
    expect(next.request.headers.get('Idempotency-Key')).not.toBe(firstKey);
    next.flush(
      { data: { ...next.request.body, id: 92, openTime: 1750444223000, swap: 0 } },
      { status: 201, statusText: 'Created' },
    );
    refreshCreated(
      { data: { ...next.request.body, id: 92, openTime: 1750444223000, swap: 0 } }.data,
    );
    expect(
      store
        .orders()
        .slice(-2)
        .map((order) => order.id),
    ).toEqual([91, 92]);
  });
  it('reports idempotency conflicts explicitly and discards the rejected attempt', () => {
    const socket = load();
    socket.quote();
    const results = add();
    http
      .expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` })
      .flush({ code: ApiErrorCode.IdempotencyKeyReused }, { status: 409, statusText: 'Conflict' });
    expect(results).toEqual([{ error: 'idempotency-conflict' }]);
    expect(store.pendingOrder()).toBeNull();
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
  });

  const legacyKey = '28d0f7ed-7330-44c4-8b0e-83c29a43e3c2';
  const legacyRequest = { ...input, openPrice: 111, openTime: 1750444222000 };

  it('opens only the current owner’s saved creation and closure snapshots', () => {
    const other = { key: legacyKey, request: { ...input, openPrice: 111 } };
    const closure = { orderId: 10, key: legacyKey, closePrice: 111 };
    sessionStorage.setItem(pendingOrderKey(2), JSON.stringify(other));
    sessionStorage.setItem(pendingClosuresKey(2), JSON.stringify([closure]));
    try {
      expect(store.restorePendingOrder()).toBeNull();
      store.restorePendingClosures();
      expect(store.pendingClosures()).toEqual([]);
      expect(store.legacyPending()).toBeNull();
      expect(store.hasLegacyClosures()).toBe(false);
      http.expectNone(() => true);
    } finally {
      sessionStorage.removeItem(pendingOrderKey(2));
      sessionStorage.removeItem(pendingClosuresKey(2));
    }
  });

  it('checks an ownerless four-field creation read-only and retains it after a missing result', () => {
    load();
    const request = { ...input, openPrice: 111 };
    const saved = JSON.stringify({ key: legacyKey, request });
    sessionStorage.setItem(legacyOrderKey, saved);
    expect(store.restorePendingOrder()).toBeNull();
    store.resolveLegacyOrder().subscribe();
    http
      .expectOne('/api/orders/operations/' + legacyKey)
      .flush({}, { status: 404, statusText: 'Not Found' });
    expect(sessionStorage.getItem(legacyOrderKey)).toBe(saved);
    http.expectNone((req) => req.method === 'POST');
    const result: AddOrderResult[] = [];
    store.resolveLegacyOrder().subscribe((value) => result.push(value));
    const order = { ...request, id: 91, swap: 0, openTime: 1234 };
    http
      .expectOne('/api/orders/operations/' + legacyKey)
      .flush({ data: order }, { status: 201, statusText: 'Created' });
    refresh([...testData.orders, order]);
    expect(result).toEqual([{ order }]);
    expect(sessionStorage.getItem(legacyOrderKey)).toBeNull();
  });

  it('keeps ownerless closures out of the retry list and compares price before consuming a lookup', () => {
    load({ ...testData, orders: [] });
    const closure = { orderId: 10, key: legacyKey, closePrice: 111 };
    const raw = JSON.stringify([closure]);
    sessionStorage.setItem(legacyClosuresKey, raw);
    store.restorePendingClosures();
    expect(store.recoverableClosures()).toEqual([]);
    const lookup = '/api/orders/10/close/operations/' + legacyKey;
    store.resolveLegacyClosures().subscribe();
    http.expectOne(lookup).flush({}, { status: 404, statusText: 'Not Found' });
    expect(sessionStorage.getItem(legacyClosuresKey)).toBe(raw);
    const order = { ...testData.orders[0], closePrice: 112, closeTime: 1234 };
    store.resolveLegacyClosures().subscribe();
    http.expectOne(lookup).flush({ data: order });
    expect(sessionStorage.getItem(legacyClosuresKey)).toBe(raw);
    store.resolveLegacyClosures().subscribe();
    http.expectOne(lookup).flush({ data: { ...order, closePrice: 111 } });
    refresh([]);
    expect(sessionStorage.getItem(legacyClosuresKey)).toBeNull();
    http.expectNone((req) => req.method === 'POST');
  });

  function restoreLegacy(): string {
    const stored = JSON.stringify({ key: legacyKey, request: legacyRequest });
    sessionStorage.setItem(legacyOrderKey, stored);
    expect(store.restorePendingOrder()).toBeNull();
    expect(store.legacyPending()).toEqual({ key: legacyKey, request: legacyRequest });
    return stored;
  }

  it('preserves a valid five-field pending across restoration and blocks replacing it', () => {
    load();
    const stored = restoreLegacy();
    expect(add()).toEqual([{ error: 'legacy-pending' }]);
    store.restorePendingOrder();
    expect(sessionStorage.getItem(legacyOrderKey)).toBe(stored);
    http.expectNone((request) => request.method === 'POST');
  });

  it('confirms the original legacy result without adding a duplicate or submitting POST', () => {
    const order = { ...legacyRequest, id: 91, swap: 0 };
    load({ ...testData, orders: [...testData.orders, order] });
    restoreLegacy();
    const results: AddOrderResult[] = [];
    store.resolveLegacyOrder().subscribe((result) => results.push(result));
    http
      .expectOne({
        method: 'GET',
        url: `${ordersDataConfig.apiBaseUrl}/orders/operations/${legacyKey}`,
      })
      .flush({ data: order }, { status: 201, statusText: 'Created' });
    refreshCreated({ data: order }.data);
    expect(results).toEqual([{ order }]);
    expect(store.orders().filter((row) => row.id === 91)).toEqual([order]);
    expect(store.legacyPending()).toBeNull();
    expect(sessionStorage.getItem(legacyOrderKey)).toBeNull();
    http.expectNone((request) => request.method === 'POST');
  });

  it('confirms a legacy creation whose order is absent from the current open list', () => {
    load();
    restoreLegacy();
    const order = { ...legacyRequest, id: 91, swap: 0 };
    const results: AddOrderResult[] = [];
    store.resolveLegacyOrder().subscribe((result) => results.push(result));
    http
      .expectOne({
        method: 'GET',
        url: `${ordersDataConfig.apiBaseUrl}/orders/operations/${legacyKey}`,
      })
      .flush({ data: order }, { status: 201, statusText: 'Created' });
    refresh(testData.orders);
    expect(results).toEqual([{ order }]);
    expect(store.orders()).toEqual(testData.orders);
    expect(store.legacyPending()).toBeNull();
    expect(sessionStorage.getItem(legacyOrderKey)).toBeNull();
  });

  it.each([0, 404, 500])(
    'retains the full legacy snapshot when result lookup fails with %s',
    (status) => {
      load();
      const stored = restoreLegacy();
      const results: AddOrderResult[] = [];
      store.resolveLegacyOrder().subscribe((result) => results.push(result));
      const request = http.expectOne(
        `${ordersDataConfig.apiBaseUrl}/orders/operations/${legacyKey}`,
      );
      if (status === 0) request.error(new ProgressEvent('error'));
      else request.flush({}, { status, statusText: 'Failure' });
      expect(results).toEqual([{ error: status === 404 ? 'operation-not-found' : 'save-failed' }]);
      expect(sessionStorage.getItem(legacyOrderKey)).toBe(stored);
      expect(store.legacyPending()?.key).toBe(legacyKey);
      expect(add()).toEqual([{ error: 'legacy-pending' }]);
    },
  );

  it('does not confirm a result that differs from the preserved legacy payload', () => {
    load();
    const stored = restoreLegacy();
    const results: AddOrderResult[] = [];
    store.resolveLegacyOrder().subscribe((result) => results.push(result));
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/operations/${legacyKey}`)
      .flush(
        { data: { ...legacyRequest, id: 91, swap: 0, openTime: legacyRequest.openTime + 1 } },
        { status: 201, statusText: 'Created' },
      );
    http.expectNone(`${ordersDataConfig.apiBaseUrl}/orders?status=open`);
    expect(results).toEqual([{ error: 'save-failed' }]);
    expect(sessionStorage.getItem(legacyOrderKey)).toBe(stored);
    expect(store.orders()).toHaveLength(3);
  });

  it.each([0, NaN, '2025-01-01', 253402300800000])(
    'discards a malformed legacy snapshot with time %s',
    (openTime) => {
      // Zero is valid in the old contract, so make its volume invalid instead.
      sessionStorage.setItem(
        legacyOrderKey,
        JSON.stringify({
          key: legacyKey,
          request: { ...legacyRequest, openTime, ...(openTime === 0 ? { size: 0 } : {}) },
        }),
      );
      store.restorePendingOrder();
      expect(store.legacyPending()).toBeNull();
      expect(sessionStorage.getItem(legacyOrderKey)).toBeNull();
    },
  );

  it('ignores invalid persisted attempts', () => {
    sessionStorage.setItem(
      PENDING_ORDER_STORAGE_KEY,
      JSON.stringify({ key: 'invalid', request: input }),
    );
    expect(store.restorePendingOrder()).toBeNull();
    expect(sessionStorage.getItem(PENDING_ORDER_STORAGE_KEY)).toBeNull();
  });

  it.each([400, 404, 500])(
    'does not append a local order after HTTP %s and permits retry',
    (status) => {
      const socket = load();
      socket.quote();
      const results = add();
      http
        .expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` })
        .flush({ message: 'Failure' }, { status, statusText: 'Failure' });
      expect(results).toEqual([
        {
          error:
            status === 400 ? 'invalid-input' : status === 404 ? 'unknown-symbol' : 'save-failed',
        },
      ]);
      expect(store.orders()).toHaveLength(3);
      expect(store.saving()).toBe(false);
      const retry = add();
      confirm();
      expect(retry[0]).toHaveProperty('order');
    },
  );

  it('rejects invalid input and missing contract mappings', () => {
    const socket = load();
    socket.quote();
    for (const invalid of [
      { ...input, size: 0 },
      { ...input, size: Infinity },
      { ...input, symbol: 'UNKNOWN' },
    ]) {
      expect(add(invalid)[0]).toHaveProperty('error');
    }
    expect(store.orders()).toHaveLength(3);
  });

  it('shows unavailable profit and prevents adding with missing contract data', () => {
    const socket = load({ ...testData, contracts: [] });
    socket.quote();
    store.selectFormSymbol('BTCUSD');
    expect(store.groups()[0].profit).toBeNull();
    expect(store.unavailablePriceReason()).toBe('missing-contract');
    expect(add()[0]).toHaveProperty('error');
  });

  it('keeps profit visible but blocks adding during disconnection and before new prices', () => {
    vi.useFakeTimers();
    try {
      const socket = load();
      socket.quote();
      store.selectFormSymbol('BTCUSD');
      socket.fail();
      expect(store.quoteFreshness().get('BTCUSD')).toBe('stale');
      expect(store.groups()[0].profit).toBe(300);
      expect(add()[0]).toHaveProperty('error');
      vi.advanceTimersByTime(1000);
      sockets[1].open();
      expect(add()[0]).toHaveProperty('error');
      sockets[1].quote();
      const results = add();
      confirm();
      expect(results[0]).toHaveProperty('order');
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('marks each symbol current only after its own quote returns following reconnect', () => {
    vi.useFakeTimers();
    try {
      const socket = load();
      socket.quote('BTCUSD');
      socket.quote('EURUSD', 1.1);
      expect([...store.quoteFreshness().values()]).toEqual(['current', 'current']);
      socket.fail();
      expect([...store.quoteFreshness().values()]).toEqual(['stale', 'stale']);
      vi.advanceTimersByTime(1000);
      sockets[1].open();
      sockets[1].quote('BTCUSD', 112);
      expect(store.quoteFreshness().get('BTCUSD')).toBe('current');
      expect(store.quoteFreshness().get('EURUSD')).toBe('stale');
      sockets[1].quote('EURUSD', 1.2);
      expect([...store.quoteFreshness().values()]).toEqual(['current', 'current']);
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('syncs changed symbols without rerunning the effect on connection status changes', () => {
    vi.useFakeTimers();
    try {
      const quoteService = TestBed.inject(QuotesService);
      const setSymbols = vi.spyOn(quoteService, 'setSymbols');
      const socket = load();
      expect(setSymbols).toHaveBeenCalledTimes(1);

      socket.fail();
      vi.advanceTimersByTime(1000);
      sockets[1].open();
      TestBed.tick();
      expect(setSymbols).toHaveBeenCalledTimes(1);
      expect(sockets[1].sent).toEqual([{ p: '/subscribe/addlist', d: ['BTCUSD', 'EURUSD'] }]);

      closeSymbol('BTCUSD');
      TestBed.tick();
      expect(setSymbols).toHaveBeenCalledTimes(2);
      expect(sockets[1].sent.at(-1)).toEqual({ p: '/subscribe/removelist', d: ['BTCUSD'] });
    } finally {
      TestBed.resetTestingModule();
      vi.useRealTimers();
    }
  });

  it('cancels unfinished HTTP requests when the page scope is destroyed', () => {
    store.load();
    const requests = http.match(() => true);
    TestBed.resetTestingModule();
    expect(requests.every((request) => request.cancelled)).toBe(true);
    expect(sockets).toHaveLength(0);
  });

  it('allows retrying after a failed dashboard load', () => {
    store.load();
    http.match(() => true)[0].flush('Unavailable', { status: 503, statusText: 'Unavailable' });
    expect(store.status()).toBe('error');
    load();
    expect(store.status()).toBe('ready');
  });
});

describe('OrdersStore on the server', () => {
  it('never reads or writes browser storage while restoring an attempt', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem');
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    try {
      TestBed.configureTestingModule({
        providers: [
          testAuth,
          provideHttpClient(),
          provideHttpClientTesting(),
          OrdersStore,
          QuotesService,
          { provide: ORDERS_DATA_CONFIG, useValue: ordersDataConfig },
          { provide: PLATFORM_ID, useValue: 'server' },
        ],
      });
      const serverStore = TestBed.inject(OrdersStore);
      expect(serverStore.restorePendingOrder()).toBeNull();
      serverStore.restorePendingClosures();
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      write.mockRestore();
      remove.mockRestore();
    }
  });
});
