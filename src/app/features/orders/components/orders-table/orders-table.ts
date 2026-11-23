import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { OrderGroup } from '../../models/order.models';
import { closeOrderErrorLabel } from '../order-labels';
import { ProfitCell } from './profit-cell';

@Component({
  selector: 'app-orders-table',
  imports: [DatePipe, DecimalPipe, ProfitCell],
  templateUrl: './orders-table.html',
  styleUrl: './orders-table.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OrdersTable {
  readonly groups = input.required<readonly OrderGroup[]>();
  readonly quoteFreshness = input.required<ReadonlyMap<string, 'waiting' | 'current' | 'stale'>>();
  readonly closeQuoteErrors = input.required<ReadonlySet<number | string>>();
  readonly expanded = input.required<ReadonlySet<string>>();
  readonly closing = input(false);
  readonly closeOrder = output<number>();
  readonly closeGroup = output<string>();
  readonly toggleGroup = output<string>();

  protected readonly closeQuoteError = closeOrderErrorLabel['stale-quote'];

  protected toggle(symbol: string): void {
    this.toggleGroup.emit(symbol);
  }

  protected closeSymbol(event: Event, symbol: string): void {
    event.stopPropagation();
    this.closeGroup.emit(symbol);
  }
}
