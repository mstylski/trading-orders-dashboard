import { isPlatformServer } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable, makeStateKey, PLATFORM_ID, TransferState } from '@angular/core';
import { forkJoin, map, Observable, of, tap, throwError, timeout } from 'rxjs';
import { ClosedOrder, CreateOrderRequest, Order, OrdersData } from '../models/order.models';
import {
  InvalidPayloadError,
  type ApiResource,
  isContract,
  isClosedOrder,
  isInstrument,
  isOrder,
  validateList,
} from './order.guards';
import { isRecord } from '../../../shared/util/type-guards';
import { privateOrdersStateName } from '../../../core/auth-session';
import { ORDERS_DATA_CONFIG } from './orders-data.config';

type OrdersSnapshot = { orders: Order[] } | { error: ApiResource | 'network' | 'unavailable' };
export const ordersStateKey = makeStateKey<OrdersSnapshot | null>(privateOrdersStateName);

@Injectable({ providedIn: 'root' })
export class OrdersApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(ORDERS_DATA_CONFIG).apiBaseUrl.replace(/\/$/, '');
  private readonly server = isPlatformServer(inject(PLATFORM_ID));
  private readonly transfer = inject(TransferState);

  close(orderId: number, closePrice: number, key: string): Observable<ClosedOrder> {
    return this.http
      .post<unknown>(
        `${this.baseUrl}/orders/${orderId}/close`,
        { closePrice },
        {
          observe: 'response',
          timeout: 5_000,
          headers: { 'Idempotency-Key': key },
        },
      )
      .pipe(
        map((response) => {
          const order: unknown = isRecord(response.body) ? response.body['data'] : undefined;
          if (
            response.status !== 201 ||
            !isClosedOrder(order) ||
            order.id !== orderId ||
            order.closePrice !== closePrice
          ) {
            throw new InvalidPayloadError('orders');
          }
          return order;
        }),
      );
  }

  resolveClosure(orderId: number, key: string): Observable<ClosedOrder> {
    return this.http
      .get<unknown>(
        `${this.baseUrl}/orders/${orderId}/close/operations/${encodeURIComponent(key)}`,
        {
          observe: 'response',
          timeout: 5_000,
          transferCache: false,
        },
      )
      .pipe(
        map((response) => {
          const order: unknown = isRecord(response.body) ? response.body['data'] : undefined;
          if (response.status !== 200 || !isClosedOrder(order) || order.id !== orderId)
            throw new InvalidPayloadError('orders');
          return order;
        }),
      );
  }

  loadOrders(): Observable<Order[]> {
    return this.http
      .get<unknown>(`${this.baseUrl}/orders?status=open`, {
        timeout: 5_000,
        transferCache: false,
      })
      .pipe(
        map((response) =>
          validateList(
            isRecord(response) ? response['data'] : undefined,
            isOrder,
            (order) => order.id,
            'orders',
          ),
        ),
      );
  }

  resolveCreation(key: string): Observable<Order> {
    return this.http
      .get<unknown>(`${this.baseUrl}/orders/operations/${encodeURIComponent(key)}`, {
        observe: 'response',
        timeout: 5_000,
        transferCache: false,
      })
      .pipe(
        map((response) => {
          const order: unknown = isRecord(response.body) ? response.body['data'] : undefined;
          if (response.status !== 201 || !isOrder(order)) throw new InvalidPayloadError('orders');
          return order;
        }),
      );
  }

  create(input: CreateOrderRequest, idempotencyKey: string): Observable<Order> {
    return this.http
      .post<unknown>(`${this.baseUrl}/orders`, input, {
        observe: 'response',
        timeout: 5_000,
        headers: { 'Idempotency-Key': idempotencyKey },
      })
      .pipe(
        map((response) => {
          const order: unknown = isRecord(response.body) ? response.body['data'] : undefined;
          if (response.status !== 201 || !isOrder(order)) throw new InvalidPayloadError('orders');
          return order;
        }),
      );
  }

  load({ fresh = false } = {}): Observable<OrdersData> {
    const snapshot = this.server || fresh ? null : this.transfer.get(ordersStateKey, null);
    if (snapshot) {
      this.transfer.remove(ordersStateKey);
      if ('error' in snapshot) {
        return throwError(() => {
          if (snapshot.error === 'network') return new HttpErrorResponse({ status: 0 });
          if (snapshot.error === 'unavailable') return new Error('Orders dashboard unavailable');
          return new InvalidPayloadError(snapshot.error);
        });
      }
    }
    const requestOptions = {
      timeout: 5_000,
      credentials: 'omit',
      ...(fresh ? { transferCache: false } : {}),
    } as const;
    const load = forkJoin({
      orders: snapshot ? of(snapshot.orders) : this.loadOrders(),
      instruments: this.http.get<unknown>(`${this.baseUrl}/instruments`, requestOptions),
      contracts: this.http.get<unknown>(`${this.baseUrl}/contract-types`, requestOptions),
    }).pipe(
      timeout({ first: 5_000 }),
      map(({ orders, instruments, contracts }) => ({
        orders,
        instruments: validateList(
          instruments,
          isInstrument,
          (instrument) => instrument.symbol,
          'instruments',
        ),
        contracts: validateList(
          contracts,
          isContract,
          (contract) => contract.contractType,
          'contracts',
        ),
      })),
    );
    if (!this.server) return load;

    return load.pipe(
      tap({
        next: ({ orders }) => {
          const dto = orders.map(({ id, symbol, side, size, openPrice, openTime, swap }) => ({
            id,
            symbol,
            side,
            size,
            openPrice,
            openTime,
            swap,
          }));
          this.transfer.set(ordersStateKey, { orders: dto });
        },
        error: (error: unknown) => {
          const code =
            error instanceof InvalidPayloadError
              ? error.resource
              : error instanceof HttpErrorResponse && error.status === 0
                ? 'network'
                : 'unavailable';
          this.transfer.set(ordersStateKey, { error: code });
        },
      }),
    );
  }
}
