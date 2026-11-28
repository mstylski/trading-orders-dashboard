import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TransferState } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { OrdersApiService, ordersStateKey } from './orders-api.service';
import { ORDERS_DATA_CONFIG, ordersDataConfig } from './orders-data.config';
import { testData } from '../testing/fixtures';
import { OrdersData } from '../models/order.models';

describe('OrdersApiService', () => {
  const idempotencyKey = '28d0f7ed-7330-44c4-8b0e-83c29a43e3c2';
  const openOrdersUrl = `${ordersDataConfig.apiBaseUrl}/orders?status=open`;
  const closedOrdersUrl = `${ordersDataConfig.apiBaseUrl}/orders?status=closed`;
  let api: OrdersApiService;
  let http: HttpTestingController;
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ORDERS_DATA_CONFIG, useValue: ordersDataConfig },
      ],
    });
    api = TestBed.inject(OrdersApiService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  function flush(
    orders: unknown = { data: testData.orders },
    instruments: unknown = testData.instruments,
    contracts: unknown = testData.contracts,
  ): void {
    const instrumentsRequest = http.expectOne(`${ordersDataConfig.apiBaseUrl}/instruments`);
    const contractsRequest = http.expectOne(`${ordersDataConfig.apiBaseUrl}/contract-types`);
    const ordersRequest = http.expectOne({ method: 'GET', url: openOrdersUrl });
    expect(ordersRequest.request.transferCache).toBe(false);
    ordersRequest.flush(orders as object);
    http.expectNone(closedOrdersUrl);
    if (!instrumentsRequest.cancelled) instrumentsRequest.flush(instruments as object);
    if (!contractsRequest.cancelled) contractsRequest.flush(contracts as object);
  }

  it('loads private open orders outside HTTP Transfer Cache', () => {
    let result: OrdersData | undefined;
    api.load().subscribe((value) => (result = value));
    flush();
    expect(result).toEqual(testData);
  });

  it('consumes the initial private orders only once and still uses HTTP for dictionaries', () => {
    const transfer = TestBed.inject(TransferState);
    transfer.set(ordersStateKey, { orders: [] });
    const result = vi.fn();
    api.load().subscribe(result);
    http.expectNone(openOrdersUrl);
    http.expectOne('/api/instruments').flush(testData.instruments);
    http.expectOne('/api/contract-types').flush(testData.contracts);
    expect(result).toHaveBeenCalledWith({ ...testData, orders: [] });
    expect(transfer.hasKey(ordersStateKey)).toBe(false);

    api.load().subscribe(result);
    flush();
    expect(result).toHaveBeenLastCalledWith(testData);
  });

  it('restores an SSR load error and makes normal requests on retry', () => {
    TestBed.inject(TransferState).set(ordersStateKey, { error: 'orders' });
    const error = vi.fn();
    api.load().subscribe({ error });
    http.expectNone(() => true);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ resource: 'orders' }));

    const result = vi.fn();
    api.load().subscribe(result);
    flush();
    expect(result).toHaveBeenCalledWith(testData);
  });

  it('bypasses private TransferState and public HTTP transfer caches during recovery', () => {
    TestBed.inject(TransferState).set(ordersStateKey, { orders: [] });
    const result = vi.fn();
    api.load({ fresh: true }).subscribe(result);
    const instruments = http.expectOne('/api/instruments');
    const contracts = http.expectOne('/api/contract-types');
    expect(instruments.request.transferCache).toBe(false);
    expect(contracts.request.transferCache).toBe(false);
    instruments.flush(testData.instruments);
    contracts.flush(testData.contracts);
    const orders = http.expectOne(openOrdersUrl);
    expect(orders.request.transferCache).toBe(false);
    orders.flush({ data: testData.orders });
    expect(result).toHaveBeenCalledWith(testData);
  });

  it('posts and resolves closures with distinct response status and without transfer caching the operation', () => {
    const closed = { ...testData.orders[0], closePrice: 111, closeTime: 1750444333000 };
    const next = vi.fn();
    api.close(10, 111, idempotencyKey).subscribe(next);
    const request = http.expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`);
    expect(request.request.body).toEqual({ closePrice: 111 });
    expect(request.request.headers.get('Idempotency-Key')).toBe(idempotencyKey);
    request.flush({ data: closed }, { status: 201, statusText: 'Created' });
    api.resolveClosure(10, idempotencyKey).subscribe(next);
    const lookup = http.expectOne(
      `${ordersDataConfig.apiBaseUrl}/orders/10/close/operations/${idempotencyKey}`,
    );
    expect(lookup.request.transferCache).toBe(false);
    lookup.flush({ data: closed });
    expect(next).toHaveBeenCalledTimes(2);
  });

  it.each([
    { closePrice: 0, closeTime: 1750444333000 },
    { closePrice: 111, closeTime: '2025-01-01' },
    { closePrice: 112, closeTime: 1750444333000 },
    { id: 20, closePrice: 111, closeTime: 1750444333000 },
  ])('rejects an invalid closure or a mismatched snapshot: %j', (fields) => {
    const error = vi.fn();
    api.close(10, 111, idempotencyKey).subscribe({ error });
    http
      .expectOne(`${ordersDataConfig.apiBaseUrl}/orders/10/close`)
      .flush(
        { data: { ...testData.orders[0], ...fields } },
        { status: 201, statusText: 'Created' },
      );
    expect(error).toHaveBeenCalledOnce();
  });

  it('refreshes open orders with one GET outside Transfer Cache', () => {
    const next = vi.fn();
    api.loadOrders().subscribe(next);
    const openRequest = http.expectOne({ method: 'GET', url: openOrdersUrl });
    expect(openRequest.request.transferCache).toBe(false);
    openRequest.flush({ data: testData.orders });
    http.expectNone(closedOrdersUrl);
    expect(next).toHaveBeenCalledWith(testData.orders);
  });

  it('posts only the creation contract and unwraps a confirmed order', () => {
    const input = {
      symbol: 'BTCUSD',
      side: 'BUY' as const,
      size: 1.5,
      openPrice: 67250.25,
    };
    const next = vi.fn();
    api.create(input, idempotencyKey).subscribe(next);
    const request = http.expectOne({
      method: 'POST',
      url: `${ordersDataConfig.apiBaseUrl}/orders`,
    });
    expect(request.request.body).toEqual(input);
    expect(request.request.headers.get('Idempotency-Key')).toBe(idempotencyKey);
    expect(next).not.toHaveBeenCalled();
    request.flush({ data: testData.orders[0] }, { status: 201, statusText: 'Created' });
    expect(next).toHaveBeenCalledWith(testData.orders[0]);
  });

  it.each([
    { status: 200, body: { data: testData.orders[0] } },
    { status: 201, body: { data: { ...testData.orders[0], id: '10' } } },
    { status: 201, body: {} },
  ])('rejects an unconfirmed or malformed creation response: %j', ({ status, body }) => {
    const error = vi.fn();
    api
      .create({ symbol: 'BTCUSD', side: 'BUY', size: 1, openPrice: 100 }, idempotencyKey)
      .subscribe({ error });
    http
      .expectOne({ method: 'POST', url: `${ordersDataConfig.apiBaseUrl}/orders` })
      .flush(body, { status, statusText: 'OK' });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ resource: 'orders' }));
  });

  it('accepts empty data and missing mappings for a recoverable dash in the UI', () => {
    const results: OrdersData[] = [];
    api.load().subscribe((value) => results.push(value));
    flush({ data: [] }, [], []);
    api.load().subscribe((value) => results.push(value));
    flush({ data: testData.orders }, [], []);
    expect(results[0].orders).toEqual([]);
    expect(results[1].orders).toHaveLength(3);
  });

  it.each([
    [],
    { data: [{ ...testData.orders[0], side: 'INVALID' }] },
    { data: [{ ...testData.orders[0], size: -1 }] },
    { data: [testData.orders[0], testData.orders[0]] },
  ])('rejects malformed order data: %j', (orders) => {
    const error = vi.fn();
    api.load().subscribe({ error });
    flush(orders);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ resource: 'orders' }));
  });

  it('rejects invalid contract sizes', () => {
    const error = vi.fn();
    api.load().subscribe({ error });
    flush(undefined, undefined, [{ contractType: 1, contractSize: 0 }]);
    expect(error).toHaveBeenCalledOnce();
  });

  it('propagates an HTTP error and allows retrying the complete request', () => {
    const error = vi.fn();
    api.load().subscribe({ error });
    const requests = http.match(() => true);
    requests[0].flush('Unavailable', { status: 503, statusText: 'Unavailable' });
    expect(error).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(3);
    expect(requests.slice(1).every((request) => request.cancelled)).toBe(true);
    http.expectNone(closedOrdersUrl);
    const next = vi.fn();
    api.load().subscribe(next);
    flush();
    expect(next).toHaveBeenCalledWith(testData);
  });

  it('ends a stalled load within five seconds and cancels all pending requests', () => {
    vi.useFakeTimers();
    try {
      const error = vi.fn();
      api.load().subscribe({ error });
      const requests = http.match(() => true);
      expect(requests).toHaveLength(3);
      vi.advanceTimersByTime(5_000);
      expect(error).toHaveBeenCalledOnce();
      expect(requests.every((request) => request.cancelled)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
