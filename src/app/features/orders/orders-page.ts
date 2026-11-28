import {
  ChangeDetectionStrategy,
  afterNextRender,
  Component,
  DestroyRef,
  ElementRef,
  inject,
  linkedSignal,
  OnInit,
  signal,
  viewChild,
} from '@angular/core';
import { OrdersStore } from './state/orders.store';
import { QuotesService } from './data/quotes.service';
import { OrdersTable } from './components/orders-table/orders-table';
import { OrderForm } from './components/order-form/order-form';
import { CloseOrdersResult, NewOrder, Order, OrderGroup } from './models/order.models';
import { Notifications } from '../../shared/ui/notifications/notifications';
import { NotificationService } from '../../shared/notifications/notification.service';
import {
  addOrderErrorLabel,
  closeOrderErrorLabel,
  priceReasonLabel,
} from './components/order-labels';

type CloseTarget = number | string;
const CLOSE_QUOTE_ERROR_TTL_MS = 10_000;

@Component({
  selector: 'app-orders-page',
  providers: [OrdersStore, QuotesService, NotificationService],
  imports: [OrdersTable, OrderForm, Notifications],
  templateUrl: './orders-page.html',
  styleUrl: './orders-page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OrdersPage implements OnInit {
  protected readonly store = inject(OrdersStore);
  protected readonly formOpen = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly closeError = signal<string | null>(null);
  protected readonly closeQuoteErrors = linkedSignal<readonly Order[], ReadonlySet<CloseTarget>>({
    source: this.store.ordersWithInvalidCloseQuote,
    computation: (orders, previous) => {
      const invalidTargets = new Set(orders.flatMap(({ id, symbol }) => [id, symbol]));
      return new Set([...(previous?.value ?? [])].filter((target) => invalidTargets.has(target)));
    },
  });
  protected readonly restoredOrder = signal<NewOrder | null>(null);
  protected readonly notifications = inject(NotificationService);
  protected readonly expanded = linkedSignal<readonly OrderGroup[], ReadonlySet<string>>({
    source: this.store.groups,
    computation: (groups, previous) => {
      const existing = new Set(groups.map((group) => group.symbol));
      return new Set([...(previous?.value ?? [])].filter((symbol) => existing.has(symbol)));
    },
  });
  protected readonly priceReasonLabel = priceReasonLabel;
  protected readonly closeRefreshError = closeOrderErrorLabel['refresh-failed'];
  private readonly addButton = viewChild<ElementRef<HTMLButtonElement>>('addButton');
  private readonly closeQuoteErrorTimers = new Map<CloseTarget, ReturnType<typeof setTimeout>>();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      for (const timer of this.closeQuoteErrorTimers.values()) clearTimeout(timer);
      this.closeQuoteErrorTimers.clear();
    });
    afterNextRender(() => {
      this.store.restorePendingClosures();
      const restored = this.store.restorePendingOrder();
      if (restored) {
        this.restoredOrder.set(restored);
        this.formOpen.set(true);
      }
      if (this.store.legacyPending()) this.formOpen.set(true);
      this.store.startSynchronization();
    });
  }

  ngOnInit(): void {
    this.store.load();
  }

  protected openForm(): void {
    this.formError.set(null);
    const pending = this.store.pendingOrder();
    this.restoredOrder.set(pending);
    if (pending) this.store.selectFormSymbol(pending.symbol);
    this.formOpen.set(true);
  }

  protected closeForm(): void {
    if (this.store.saving()) return;
    this.hideForm();
  }

  protected selectSymbol(symbol: string): void {
    this.formError.set(null);
    this.store.selectFormSymbol(symbol);
  }

  protected addOrder(input: NewOrder): void {
    this.formError.set(null);
    this.store.addOrder(input).subscribe((result) => {
      if ('error' in result) {
        this.formError.set(addOrderErrorLabel[result.error]);
        return;
      }
      this.finishCreation(result.order, `Dodano zlecenie nr ${result.order.id}`);
    });
  }

  protected resolveLegacyOrder(): void {
    this.formError.set(null);
    this.store.resolveLegacyOrder().subscribe((result) => {
      if ('error' in result) {
        this.formError.set(
          result.error === 'save-failed'
            ? 'Nie udało się sprawdzić wyniku. Zachowano dane zlecenia. Spróbuj ponownie.'
            : addOrderErrorLabel[result.error],
        );
        return;
      }
      this.finishCreation(result.order, `Potwierdzono zlecenie nr ${result.order.id}`);
    });
  }

  protected closeOrder(id: number): void {
    this.closeError.set(null);
    this.store.closeOrder(id).subscribe((result) => this.handleClosed(result, id));
  }
  protected closeGroup(symbol: string): void {
    this.closeError.set(null);
    this.store.closeGroup(symbol).subscribe((result) => this.handleClosed(result, symbol));
  }

  protected resolveClosure(id: number): void {
    this.closeError.set(null);
    this.store.resolveClosure(id).subscribe((result) => this.handleClosed(result));
  }

  protected resolveLegacyClosures(): void {
    this.closeError.set(null);
    this.store.resolveLegacyClosures().subscribe((result) => this.handleClosed(result));
  }

  protected retryCloseRefresh(): void {
    this.closeError.set(null);
    this.store.retryCloseRefresh().subscribe((result) => this.handleClosed(result));
  }

  protected toggleGroup(symbol: string): void {
    this.expanded.update((expanded) => {
      const next = new Set(expanded);
      if (next.has(symbol)) next.delete(symbol);
      else next.add(symbol);
      return next;
    });
  }

  private finishCreation(order: Order, message: string): void {
    if (this.store.orders().some(({ id }) => id === order.id)) {
      this.expanded.update((expanded) => new Set([...expanded, order.symbol]));
    }
    this.notifications.notify(message);
    this.hideForm();
  }

  private hideForm(): void {
    this.restoredOrder.set(null);
    this.formOpen.set(false);
    this.formError.set(null);
    this.store.selectFormSymbol(null);
    this.addButton()?.nativeElement.focus();
  }

  private handleClosed({ ids, error }: CloseOrdersResult, target?: CloseTarget): void {
    if (ids.length) this.notifications.notify(`Zamknięto zlecenie nr ${ids.join(', ')}`);
    if (error === 'stale-quote' && target !== undefined) {
      const invalidIds =
        typeof target === 'string'
          ? this.store
              .ordersWithInvalidCloseQuote()
              .filter(({ symbol }) => symbol === target)
              .map(({ id }) => id)
          : [];
      this.showCloseQuoteErrors([target, ...invalidIds]);
    } else if (error && error !== 'refresh-failed') {
      this.closeError.set(closeOrderErrorLabel[error]);
    }
  }

  private showCloseQuoteErrors(targets: readonly CloseTarget[]): void {
    this.closeQuoteErrors.update((errors) => new Set([...errors, ...targets]));
    for (const target of targets) {
      clearTimeout(this.closeQuoteErrorTimers.get(target));
      this.closeQuoteErrorTimers.set(
        target,
        setTimeout(() => {
          this.closeQuoteErrorTimers.delete(target);
          this.closeQuoteErrors.update((errors) =>
            errors.has(target) ? new Set([...errors].filter((key) => key !== target)) : errors,
          );
        }, CLOSE_QUOTE_ERROR_TTL_MS),
      );
    }
  }
}
