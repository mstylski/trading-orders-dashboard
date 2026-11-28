import {
  computed,
  DestroyRef,
  effect,
  inject,
  Injectable,
  PLATFORM_ID,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpErrorResponse } from '@angular/common/http';
import { isPlatformBrowser } from '@angular/common';
import {
  catchError,
  defer,
  EMPTY,
  finalize,
  forkJoin,
  map,
  Observable,
  of,
  ReplaySubject,
  switchMap,
  takeUntil,
} from 'rxjs';
import { ApiErrorCode } from '../../../../../api/contracts/api-error-code';
import { OrdersApiService } from '../data/orders-api.service';
import { InvalidPayloadError } from '../data/order.guards';
import { isRecord } from '../../../shared/util/type-guards';
import { AuthService } from '../../../core/auth.service';
import { QuotesService } from '../data/quotes.service';
import { OrdersChannel, ORDERS_SYNC_CONFIG } from '../data/orders-channel';
import { applyQuotes, buildContractSizes, prepareOrderGroups } from '../domain/orders';
import {
  AddOrderResult,
  CloseOrderError,
  CloseOrdersResult,
  ContractSizeBySymbol,
  CreateOrderRequest,
  LoadStatus,
  NewOrder,
  Order,
  OrdersData,
  PriceUnavailableReason,
} from '../models/order.models';
import {
  LegacyPendingOrder,
  PendingOrder,
  PendingClosure,
  readPendingClosures,
  readLegacyPending,
  readPending,
  sameOrder,
  validInput,
} from './orders.store.helpers';

import {
  legacyOrderKey,
  legacyClosuresKey,
  pendingOrderKey,
  pendingClosuresKey,
  PendingStorage,
} from './pending-storage';

interface ClosureRefresh {
  readonly legacy?: boolean;
  readonly confirmed: readonly { key: string; orderId: number }[];
  readonly conflicts: readonly number[];
  readonly error?: CloseOrderError;
}

@Injectable()
export class OrdersStore {
  // Each dashboard instance belongs to the account that opened it.
  private readonly auth = inject(AuthService);
  private readonly owner = this.auth.user()!.id;
  private readonly contextEnded = new ReplaySubject<void>(1);
  private active = true;
  private readonly storage = inject(PendingStorage);
  private readonly legacyDeferred = signal(false);
  private readonly legacyClosureState = signal<readonly PendingClosure[]>([]);
  readonly hasLegacyClosures = computed(() => this.legacyClosureState().length > 0);
  private readonly api = inject(OrdersApiService);
  private readonly quoteService = inject(QuotesService);
  private readonly channel = inject(OrdersChannel);
  private readonly syncConfig = inject(ORDERS_SYNC_CONFIG);
  private releaseChannel?: () => void;
  private syncTimer?: ReturnType<typeof setTimeout>;
  private refreshInFlight = false;
  private refreshRequested = false;
  private refreshWaiters: ReplaySubject<boolean>[] = [];
  private activeRefreshWaiters: ReplaySubject<boolean>[] = [];
  readonly synchronizationError = signal(false);
  readonly synchronizing = signal(false);
  readonly ordersConnectionStatus = this.channel.status;
  private readonly destroyRef = inject(DestroyRef);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly pendingState = signal<PendingOrder | null>(null);
  private readonly legacyPendingState = signal<LegacyPendingOrder | null>(null);
  private readonly orderState = signal<readonly Order[]>([]);
  private readonly pendingClosureState = signal<readonly PendingClosure[]>([]);
  private readonly newClosureKeys = signal<ReadonlySet<string>>(new Set());
  private readonly closingState = signal(false);
  private readonly failedClosureRefresh = signal<ClosureRefresh | null>(null);
  private refreshVersion = 0;
  private appliedRefreshVersion = 0;
  private readonly symbolState = signal<readonly string[]>([]);
  private readonly contractState = signal<ContractSizeBySymbol>(new Map());
  private readonly loadingState = signal<LoadStatus>('idle');
  private readonly errorState = signal<string | null>(null);
  private readonly selectedSymbolState = signal<string | null>(null);
  private readonly savingState = signal(false);

  // Read models for the page and its form.
  readonly orders = this.orderState.asReadonly();
  readonly pendingClosures = this.pendingClosureState.asReadonly();
  readonly recoverableClosures = computed(() => {
    const newKeys = this.newClosureKeys();
    const confirmedKeys = new Set(this.failedClosureRefresh()?.confirmed.map(({ key }) => key));
    return this.pendingClosures().filter(({ key }) => !newKeys.has(key) && !confirmedKeys.has(key));
  });
  readonly closing = this.closingState.asReadonly();
  readonly closeRefreshRequired = computed(() => this.failedClosureRefresh() !== null);
  readonly closeBlocked = computed(() => this.closing() || this.closeRefreshRequired());
  readonly symbols = this.symbolState.asReadonly();
  readonly contractSizes = this.contractState.asReadonly();
  readonly status = this.loadingState.asReadonly();
  readonly error = this.errorState.asReadonly();
  readonly selectedSymbol = this.selectedSymbolState.asReadonly();
  readonly saving = this.savingState.asReadonly();
  readonly pendingOrder = computed(() => this.pendingState()?.request ?? null);
  readonly legacyPending = this.legacyPendingState.asReadonly();
  readonly reviewingLegacy = computed(
    () => !!this.legacyPending() && !this.pendingOrder() && !this.legacyDeferred(),
  );
  readonly quotes = this.quoteService.quotes;
  readonly connectionStatus = this.quoteService.status;
  readonly retryDelay = this.quoteService.retryDelay;
  readonly ordersWithInvalidCloseQuote = computed(() => {
    const pendingIds = new Set(this.pendingClosures().map(({ orderId }) => orderId));
    return this.orders().filter(
      ({ id, symbol }) => !pendingIds.has(id) && this.freshClosePrice(symbol) === null,
    );
  });
  readonly quoteFreshness = computed(() => {
    const quotes = this.quotes();
    const fresh = this.quoteService.fresh();
    const connected = this.connectionStatus() === 'connected';
    return new Map(
      this.groups().map(
        (group) =>
          [
            group.symbol,
            !quotes.has(group.symbol)
              ? 'waiting'
              : connected && fresh.has(group.symbol)
                ? 'current'
                : 'stale',
          ] as const,
      ),
    );
  });
  private readonly groupedOrders = computed(() => prepareOrderGroups(this.orders()));
  readonly groups = computed(() =>
    applyQuotes(this.groupedOrders(), this.quotes(), this.contractSizes()),
  );
  readonly selectedPrice = computed(
    () => this.quotes().get(this.selectedSymbol() ?? '')?.bid ?? null,
  );
  readonly unavailablePriceReason = computed<PriceUnavailableReason | null>(() => {
    const symbol = this.selectedSymbol();
    if (!symbol) return 'select-symbol';
    if (!this.contractSizes().has(symbol)) return 'missing-contract';
    if (this.connectionStatus() !== 'connected') return 'disconnected';
    if (!this.quoteService.isFresh(symbol)) return 'awaiting-quote';
    if ((this.selectedPrice() ?? 0) <= 0) return 'invalid-price';
    return null;
  });
  private readonly desiredSymbols = computed(() => {
    if (this.status() !== 'ready') return null;
    const symbols = new Set(this.orders().map((order) => order.symbol));
    const selected = this.selectedSymbol();
    if (selected) symbols.add(selected);
    return symbols;
  });

  constructor() {
    this.auth.changes
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.clearContext());
    this.destroyRef.onDestroy(() => this.clearContext());
    if (this.browser) {
      effect(() => {
        const symbols = this.desiredSymbols();
        if (symbols) untracked(() => this.quoteService.setSymbols(symbols));
      });
    }
  }

  private clearContext(): void {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.syncTimer);
    this.releaseChannel?.();
    this.releaseChannel = undefined;
    for (const waiter of [...this.refreshWaiters, ...this.activeRefreshWaiters]) waiter.complete();
    this.refreshWaiters = [];
    this.activeRefreshWaiters = [];
    this.refreshRequested = false;
    this.synchronizing.set(false);
    // Unsubscribing does not establish whether a backend write committed.
    // Keep its owner-scoped storage intact for recovery after signing back in.
    this.contextEnded.next();
    this.contextEnded.complete();
    this.orderState.set([]);
    this.pendingState.set(null);
    this.pendingClosureState.set([]);
    this.legacyPendingState.set(null);
    this.legacyClosureState.set([]);
    this.newClosureKeys.set(new Set());
    this.failedClosureRefresh.set(null);
    this.symbolState.set([]);
    this.contractState.set(new Map());
    this.selectedSymbolState.set(null);
    this.errorState.set(null);
    this.loadingState.set('idle');
    this.savingState.set(false);
    this.closingState.set(false);
    if (this.browser && this.quoteService.status() !== 'idle') {
      this.quoteService.setSymbols([]);
    }
  }

  private inContext<T>(operation: () => Observable<T>): Observable<T> {
    return defer(() => (this.active ? operation() : EMPTY)).pipe(
      // Replay also blocks subscriptions created before, but started after, invalidation.
      takeUntil(this.contextEnded),
      takeUntilDestroyed(this.destroyRef),
    );
  }

  // Called after browser hydration. A pending write can already have committed,
  // so restoration must retain both its key and the original quoted price.
  restorePendingOrder(): CreateOrderRequest | null {
    if (!this.browser || !this.active) return null;
    const pending = this.storage.read(pendingOrderKey(this.owner), readPending);
    if (pending) this.pendingState.set(pending);
    this.legacyPendingState.set(
      this.storage.read(legacyOrderKey, (raw) => readLegacyPending(raw) ?? readPending(raw)),
    );
    const request = this.pendingOrder();
    if (request) this.selectedSymbolState.set(request.symbol);
    return request;
  }

  restorePendingClosures(): void {
    if (!this.browser || !this.active) return;
    this.legacyClosureState.set(this.storage.read(legacyClosuresKey, readPendingClosures) ?? []);
    const pending = this.storage.read(pendingClosuresKey(this.owner), readPendingClosures);
    if (pending) this.pendingClosureState.set(pending);
  }

  private setPendingClosures(pending: readonly PendingClosure[]): void {
    this.pendingClosureState.set(pending);
    this.storage.write(pendingClosuresKey(this.owner), pending.length ? pending : null);
  }

  private setPendingOrder(pending: PendingOrder | null): void {
    this.pendingState.set(pending);
    this.storage.write(pendingOrderKey(this.owner), pending);
  }

  // Load and validate the initial snapshot.
  load(): void {
    if (!this.active) return;
    if (this.status() !== 'idle' && this.status() !== 'error') return;
    this.refreshRequested = true;
    this.runRefresh(true);
  }

  private applyLoadedData(data: OrdersData, version: number): void {
    this.applyOrders(data.orders, version);
    const { instruments, contracts } = data;
    this.symbolState.set(instruments.map((instrument) => instrument.symbol));
    this.contractState.set(buildContractSizes(instruments, contracts));
    this.loadingState.set('ready');
  }

  private applyOrders(orders: readonly Order[], version: number): void {
    // A newer request supersedes this snapshot once its data has been applied.
    if (version <= this.appliedRefreshVersion) return;
    this.appliedRefreshVersion = version;
    this.orderState.set(orders);
  }

  private refreshOrders(): Observable<boolean> {
    return defer(() => {
      if (!this.active) return EMPTY;
      const waiter = new ReplaySubject<boolean>(1);
      this.refreshWaiters.push(waiter);
      this.refreshRequested = true;
      clearTimeout(this.syncTimer);
      this.syncTimer = undefined;
      if (!this.refreshInFlight) this.runRefresh();
      return waiter.asObservable();
    });
  }

  // Called only after the browser consumed the transferred startup state.
  startSynchronization(): void {
    if (!this.browser || !this.active || this.releaseChannel) return;
    this.releaseChannel = this.channel.start(this.owner, () => this.scheduleSynchronization());
  }

  retrySynchronization(): void {
    if (!this.active) return;
    this.scheduleSynchronization();
    this.channel.retry();
  }

  private scheduleSynchronization(): void {
    if (!this.active) return;
    this.refreshRequested = true;
    // Preserve a dirty flag during reads; ignoring these hints loses committed changes.
    if (this.refreshInFlight || this.syncTimer !== undefined) return;
    // The first hint fixes the deadline; later hints cannot starve the read.
    this.syncTimer = setTimeout(() => {
      this.syncTimer = undefined;
      this.runRefresh();
    }, this.syncConfig.coalesceMs);
  }

  private runRefresh(initial = false): void {
    if (!this.active || this.refreshInFlight || !this.refreshRequested) return;
    clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
    this.refreshRequested = false;
    this.refreshInFlight = true;
    this.synchronizing.set(true);
    const waiters = this.refreshWaiters;
    this.refreshWaiters = [];
    this.activeRefreshWaiters = waiters;
    const version = ++this.refreshVersion;
    // A failed startup has no validated dictionaries. Recover through the full
    // initialization path, serialized with all other reads, using fresh HTTP data.
    const initialize = this.status() !== 'ready';
    if (initialize) {
      this.loadingState.set('loading');
      this.errorState.set(null);
    }
    const finish = (success: boolean) => {
      this.refreshInFlight = false;
      this.activeRefreshWaiters = [];
      if (!this.active) return;
      this.synchronizing.set(false);
      this.synchronizationError.set(!success);
      for (const waiter of waiters) {
        waiter.next(success);
        waiter.complete();
      }
      if (this.refreshRequested && !this.refreshInFlight) {
        if (this.refreshWaiters.length) this.runRefresh();
        else this.scheduleSynchronization();
      }
    };
    const read = initialize
      ? this.api.load({ fresh: !initial }).pipe(
          map((data) => {
            this.applyLoadedData(data, version);
          }),
        )
      : this.api.loadOrders().pipe(map((orders) => this.applyOrders(orders, version)));
    read.pipe(takeUntil(this.contextEnded), takeUntilDestroyed(this.destroyRef)).subscribe({
      error: (error: unknown) => {
        if (this.active && initialize) this.handleLoadError(error);
        finish(false);
      },
      complete: () => finish(true),
    });
  }

  private handleLoadError(error: unknown): void {
    this.loadingState.set('error');
    if (error instanceof InvalidPayloadError) {
      const resourceLabel = {
        orders: 'zlecenia',
        instruments: 'instrumenty',
        contracts: 'typy kontraktów',
      }[error.resource];
      this.errorState.set(`Nieprawidłowe dane: ${resourceLabel}.`);
    } else if (error instanceof HttpErrorResponse && error.status === 0) {
      this.errorState.set('Brak połączenia z serwerem danych. Sprawdź sieć i spróbuj ponownie.');
    } else {
      this.errorState.set('Nie udało się pobrać zleceń lub danych instrumentów. Spróbuj ponownie.');
    }
  }

  // Keep the form symbol in the quote subscription set.
  selectFormSymbol(symbol: string | null): void {
    if (!this.active) return;
    this.selectedSymbolState.set(symbol && this.symbols().includes(symbol) ? symbol : null);
  }

  // The creation response confirms the operation; the list determines visibility.
  addOrder(input: NewOrder): Observable<AddOrderResult> {
    return this.inContext(() => this.createOrder(input));
  }

  resolveLegacyOrder(): Observable<AddOrderResult> {
    return this.inContext(() => {
      if (this.saving()) return of<AddOrderResult>({ error: 'saving' });
      const pending = this.legacyPending();
      if (!pending) return of<AddOrderResult>({ error: 'invalid-input' });
      this.savingState.set(true);
      return this.api.resolveCreation(pending.key).pipe(
        switchMap((order) => {
          if (
            !sameOrder(order, pending.request) ||
            order.openPrice !== pending.request.openPrice ||
            (pending.request.openTime !== undefined && order.openTime !== pending.request.openTime)
          ) {
            throw new InvalidPayloadError('orders');
          }
          return this.refreshOrders().pipe(
            map((applied): AddOrderResult => {
              if (!applied) return { error: 'save-failed' };
              this.legacyPendingState.set(null);
              this.storage.write(legacyOrderKey, null);
              return { order };
            }),
          );
        }),
        catchError((error: unknown) =>
          of<AddOrderResult>({
            error:
              error instanceof HttpErrorResponse && error.status === 404
                ? 'operation-not-found'
                : 'save-failed',
          }),
        ),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.savingState.set(false)),
      );
    });
  }

  deferLegacyRecovery(): void {
    if (!this.active) return;
    this.legacyDeferred.set(true);
  }

  resolveLegacyClosures(): Observable<CloseOrdersResult> {
    return this.inContext(() =>
      this.closeBlocked() || !this.hasLegacyClosures()
        ? of<CloseOrdersResult>({ ids: [], error: 'invalid-input' })
        : this.performClosures(this.legacyClosureState(), true, true),
    );
  }

  private createOrder(input: NewOrder): Observable<AddOrderResult> {
    if (this.saving()) return of({ error: 'saving' });
    if (this.reviewingLegacy()) return of({ error: 'legacy-pending' });
    if (this.status() !== 'ready' || !validInput(input)) {
      return of({ error: 'invalid-input' });
    }
    let pending = this.pendingState();
    // An uncertain request may already be committed. Only confirmation of that
    // snapshot is allowed until its outcome is known; edits cannot replace it.
    if (pending && !sameOrder(pending.request, input)) return of({ error: 'invalid-input' });
    if (!pending) {
      if (!this.symbols().includes(input.symbol)) return of({ error: 'invalid-input' });
      if (!this.contractSizes().has(input.symbol)) return of({ error: 'missing-contract' });
      const quote = this.quotes().get(input.symbol);
      if (!quote || quote.bid <= 0 || !this.quoteService.isFresh(input.symbol)) {
        return of({ error: 'stale-quote' });
      }
      pending = {
        key: crypto.randomUUID(),
        request: {
          symbol: input.symbol,
          side: input.side,
          size: input.size,
          openPrice: quote.bid,
        },
      };
      // Persist before starting HTTP, including when navigation cancels the client.
      this.setPendingOrder(pending);
    }
    this.savingState.set(true);
    return this.api.create(pending.request, pending.key).pipe(
      // Stored creation responses are historical. Only an authoritative read can
      // decide whether this order is still open after a replay or another tab.
      switchMap((order) =>
        this.refreshOrders().pipe(
          map((applied): AddOrderResult => {
            if (!applied) return { error: 'save-failed' };
            this.setPendingOrder(null);
            return { order };
          }),
        ),
      ),
      catchError((error: unknown) => this.handleCreateOrderError(error)),
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.savingState.set(false)),
    );
  }

  private handleCreateOrderError(error: unknown): Observable<AddOrderResult> {
    if (error instanceof HttpErrorResponse && [400, 404, 409].includes(error.status)) {
      this.setPendingOrder(null);
    }
    return of<AddOrderResult>({
      error:
        error instanceof HttpErrorResponse && error.status === 404
          ? 'unknown-symbol'
          : error instanceof HttpErrorResponse && error.status === 400
            ? 'invalid-input'
            : error instanceof HttpErrorResponse &&
                error.status === 409 &&
                isRecord(error.error) &&
                error.error['code'] === ApiErrorCode.IdempotencyKeyReused
              ? 'idempotency-conflict'
              : 'save-failed',
    });
  }

  closeOrder(id: number): Observable<CloseOrdersResult> {
    return this.inContext(() => this.closeOrders([id]));
  }

  closeGroup(symbol: string): Observable<CloseOrdersResult> {
    return this.inContext(() =>
      this.closeOrders(
        this.orders()
          .filter((order) => order.symbol === symbol)
          .map((order) => order.id),
      ),
    );
  }

  resolveClosure(id: number): Observable<CloseOrdersResult> {
    return this.inContext(() => {
      if (this.closeBlocked()) return of({ ids: [], error: this.closeBlockedError() });
      const pending = this.pendingClosures().find((item) => item.orderId === id);
      return pending
        ? this.performClosures([pending], true)
        : of({ ids: [], error: 'invalid-input' as const });
    });
  }

  retryCloseRefresh(): Observable<CloseOrdersResult> {
    return this.inContext(() => {
      if (this.closing()) return of<CloseOrdersResult>({ ids: [], error: 'saving' });
      const batch = this.failedClosureRefresh();
      if (!batch) return of<CloseOrdersResult>({ ids: [] });
      this.closingState.set(true);
      return this.synchronizeClosures(batch).pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.closingState.set(false)),
      );
    });
  }

  private closeBlockedError(): CloseOrderError {
    return this.closing() ? 'saving' : 'refresh-failed';
  }

  private freshClosePrice(symbol: string): number | null {
    const bid = this.quotes().get(symbol)?.bid;
    return bid !== undefined && Number.isFinite(bid) && bid > 0 && this.quoteService.isFresh(symbol)
      ? bid
      : null;
  }

  private closeOrders(ids: readonly number[]): Observable<CloseOrdersResult> {
    if (this.closeBlocked()) return of({ ids: [], error: this.closeBlockedError() });
    if (this.status() !== 'ready' || !ids.length) return of({ ids: [], error: 'invalid-input' });
    const attempts: PendingClosure[] = [];
    const newKeys = new Set<string>();
    for (const orderId of ids) {
      const existing = this.pendingClosures().find((item) => item.orderId === orderId);
      if (existing) {
        attempts.push(existing);
        continue;
      }
      const order = this.orders().find((item) => item.id === orderId);
      if (!order) return of({ ids: [], error: 'unknown-order' });
      const closePrice = this.freshClosePrice(order.symbol);
      if (closePrice === null) return of({ ids: [], error: 'stale-quote' });
      const key = crypto.randomUUID();
      newKeys.add(key);
      attempts.push({ orderId, key, closePrice });
    }
    // Save every group member before any HTTP request can commit.
    this.newClosureKeys.set(newKeys);
    this.setPendingClosures([
      ...this.pendingClosures().filter((item) => !ids.includes(item.orderId)),
      ...attempts,
    ]);
    return this.performClosures(attempts, false);
  }

  private performClosures(
    attempts: readonly PendingClosure[],
    lookup: boolean,
    legacy = false,
  ): Observable<CloseOrdersResult> {
    this.closingState.set(true);
    const requests = attempts.map((attempt) =>
      (lookup
        ? this.api.resolveClosure(attempt.orderId, attempt.key)
        : this.api.close(attempt.orderId, attempt.closePrice, attempt.key)
      ).pipe(
        map((order) => {
          if (order.closePrice !== attempt.closePrice) throw new InvalidPayloadError('orders');
          return { key: attempt.key, orderId: attempt.orderId };
        }),
        catchError((error: unknown) => {
          const known = error instanceof HttpErrorResponse;
          const code =
            known && error.status === 409 && isRecord(error.error) ? error.error['code'] : null;
          // A missing lookup result can still be in flight. Preserve its key and
          // snapshot; only an explicit retry may submit them again.
          if (!lookup && known && [400, 404, 409].includes(error.status)) {
            this.setPendingClosures(
              this.pendingClosures().filter((item) => item.key !== attempt.key),
            );
          }
          const reason: CloseOrderError =
            known && error.status === 404
              ? lookup
                ? 'operation-not-found'
                : 'unknown-order'
              : known && error.status === 400
                ? 'invalid-input'
                : code === ApiErrorCode.OrderAlreadyClosed
                  ? 'already-closed'
                  : code === ApiErrorCode.IdempotencyKeyReused
                    ? 'idempotency-conflict'
                    : 'save-failed';
          return of({ error: reason, orderId: attempt.orderId });
        }),
      ),
    );
    return forkJoin(requests).pipe(
      switchMap((results) => {
        const confirmed = results.filter((result) => 'key' in result);
        const conflicts = results.flatMap((result) =>
          'error' in result && result.error === 'already-closed' ? [result.orderId] : [],
        );
        const errors = results.flatMap((result) => ('error' in result ? [result.error] : []));
        const error = errors.find((reason) => reason !== 'already-closed') ?? errors[0];
        if (!confirmed.length && !conflicts.length) return of({ ids: [], error });
        return this.synchronizeClosures({ confirmed, conflicts, error, legacy });
      }),
      takeUntilDestroyed(this.destroyRef),
      finalize(() => {
        this.newClosureKeys.set(new Set());
        this.closingState.set(false);
      }),
    );
  }

  private synchronizeClosures(batch: ClosureRefresh): Observable<CloseOrdersResult> {
    const confirmedIds = batch.confirmed.map(({ orderId }) => orderId);
    const closedIds = new Set([...confirmedIds, ...batch.conflicts]);
    return this.refreshOrders().pipe(
      map((refreshed): CloseOrdersResult => {
        // Use the rendered snapshot even when a newer refresh superseded this response.
        if (!refreshed || this.orders().some(({ id }) => closedIds.has(id))) {
          this.failedClosureRefresh.set(batch);
          const error = batch.error === 'already-closed' ? undefined : batch.error;
          return { ids: [], error: error ?? 'refresh-failed' };
        }
        const keys = new Set(batch.confirmed.map(({ key }) => key));
        if (batch.legacy) {
          const remaining = this.legacyClosureState().filter(({ key }) => !keys.has(key));
          this.legacyClosureState.set(remaining);
          this.storage.write(legacyClosuresKey, remaining.length ? remaining : null);
        } else {
          this.setPendingClosures(this.pendingClosures().filter(({ key }) => !keys.has(key)));
        }
        this.failedClosureRefresh.set(null);
        return {
          ids: confirmedIds,
          ...(batch.error ? { error: batch.error } : {}),
        };
      }),
    );
  }
}
