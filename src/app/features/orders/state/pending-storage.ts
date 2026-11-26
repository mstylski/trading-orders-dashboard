import { isPlatformBrowser } from '@angular/common';
import { inject, Injectable, PLATFORM_ID } from '@angular/core';
import { PendingClosure, PendingOrder } from './orders.store.helpers';

export const legacyOrderKey = 'trading-orders.pending-order.v1';
export const legacyClosuresKey = 'trading-orders.pending-closures.v1';
export const pendingOrderKey = (userId: number) => 'trading-orders.pending-order.v2.' + userId;
export const pendingClosuresKey = (userId: number) =>
  'trading-orders.pending-closures.v2.' + userId;

@Injectable({ providedIn: 'root' })
export class PendingStorage {
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  // A blocked storage write must still survive switching accounts in this tab.
  private readonly fallback = new Map<string, string | null>();

  read<T>(key: string, decode: (value: unknown) => T | null): T | null {
    if (!this.browser) return null;
    let raw: string | null;
    try {
      raw = this.fallback.has(key) ? this.fallback.get(key)! : sessionStorage.getItem(key);
    } catch {
      return null;
    }
    if (raw === null) return null;
    try {
      const result = decode(JSON.parse(raw));
      if (result !== null) return result;
    } catch {
      /* Discard an unreadable snapshot independently of the other keys. */
    }
    this.write(key, null);
    return null;
  }

  write(key: string, value: PendingOrder | readonly PendingClosure[] | null): void {
    if (!this.browser) return;
    const raw = value === null ? null : JSON.stringify(value);
    try {
      if (raw === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, raw);
      this.fallback.delete(key);
    } catch {
      this.fallback.set(key, raw);
    }
  }
}
