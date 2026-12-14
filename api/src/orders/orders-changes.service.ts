import { Injectable } from '@nestjs/common';
import { eventLog } from '../../contracts/observability.server';
import { randomUUID } from 'node:crypto';

export interface OrdersChanged {
  schemaVersion: 1;
  eventId: string;
  occurredAt: string;
}

// In-process invalidation only: PostgreSQL remains authoritative. A delivery
// failure must never turn a committed HTTP operation into an apparent failure.
@Injectable()
export class OrdersChangesService {
  private transport?: (userId: number, event: OrdersChanged) => Promise<void>;

  attach(transport: (userId: number, event: OrdersChanged) => Promise<void>): () => void {
    this.transport = transport;
    return () => {
      if (this.transport === transport) this.transport = undefined;
    };
  }

  publish(userId: number): void {
    const event: OrdersChanged = {
      schemaVersion: 1,
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
    };
    void Promise.resolve()
      .then(() => this.transport?.(userId, event))
      .catch(() => {
        eventLog('api', 'warn', 'orders_publication_failed');
      });
  }
}
