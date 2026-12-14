import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { eventLog } from '../../contracts/observability.server';
import { createHash } from 'node:crypto';
import { isUUID } from 'class-validator';
import { Prisma } from '../../prisma/generated/client';
import { PrismaService } from '../prisma/prisma.service';
import { CloseOrderDto } from './close-order.dto';
import { CreateOrderDto } from './create-order.dto';
import { invalidOrder } from './invalid-order';
import { closureScope, orderAlreadyClosed, parseOrderId, replayClosure } from './order-closure';
import { creationScope, replayCreation } from './order-creation';
import { closedOrderSelect, orderSelect, toClosedOrder, toOrder } from './order.mapper';
import { ClosedOrder, ClosureResult, CreationResult, Order } from './order.models';
import { OrdersChangesService } from './orders-changes.service';

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly changes: OrdersChangesService,
  ) {}

  private changed(userId: number): void {
    try {
      this.changes.publish(userId);
    } catch {
      eventLog('api', 'warn', 'orders_publication_failed');
    }
  }

  // Resolve an existing operation without submitting its legacy payload or
  // changing the request hash. A missing record never authorizes a new write.
  async findCreation(userId: number, suppliedKey: string): Promise<CreationResult> {
    if (!isUUID(suppliedKey)) throw new BadRequestException('Operation key must be a UUID');
    const saved = await this.prisma.client.orderCreation.findUnique({
      where: { userId_scope_key: { userId, scope: creationScope, key: suppliedKey.toLowerCase() } },
    });
    if (!saved) throw new NotFoundException('Order operation not found');
    return replayCreation(saved, saved.requestHash);
  }

  async create(
    userId: number,
    input: CreateOrderDto,
    suppliedKey: string | undefined,
  ): Promise<CreationResult> {
    if (typeof suppliedKey !== 'string' || !isUUID(suppliedKey)) {
      throw new BadRequestException('Idempotency-Key must be a UUID');
    }
    const key = suppliedKey.toLowerCase();
    // Hash only validated DTO fields, in a fixed order. JSON property ordering
    // and equivalent numeric spellings must not change request identity.
    const normalizedInput = {
      symbol: input.symbol,
      side: input.side,
      size: input.size,
      openPrice: input.openPrice,
    };
    const requestHash = createHash('sha256').update(JSON.stringify(normalizedInput)).digest('hex');
    const where = { userId_scope_key: { userId, scope: creationScope, key } };
    const existing = await this.prisma.client.orderCreation.findUnique({ where });
    if (existing) return replayCreation(existing, requestHash);

    try {
      const result = await this.prisma.client.$transaction(async (tx) => {
        // The unique reservation blocks concurrent requests until this complete
        // transaction commits or rolls back. No pending reservation is committed.
        await tx.orderCreation.create({ data: { userId, scope: creationScope, key, requestHash } });
        const instrument = await tx.instrument.findUnique({
          where: { symbol: input.symbol },
          select: { symbol: true },
        });
        if (!instrument) throw new NotFoundException('Instrument not found');
        const row = await tx.order.create({
          data: {
            userId,
            symbol: input.symbol,
            side: input.side,
            size: new Prisma.Decimal(input.size.toString()),
            openPrice: new Prisma.Decimal(input.openPrice.toString()),
            openTime: new Date(),
            swap: 0,
          },
          select: orderSelect,
        });
        const body = { data: { ...toOrder(row) } };
        await tx.orderCreation.update({
          where,
          data: { orderId: row.id, statusCode: 201, responseBody: body },
        });
        return { statusCode: 201, body };
      });
      this.changed(userId);
      return result;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        // PostgreSQL has waited for the competing transaction. Read its durable
        // result outside our now-rolled-back transaction, including after restart.
        const saved = await this.prisma.client.orderCreation.findUnique({ where });
        if (saved) return replayCreation(saved, requestHash);
      }
      throw error;
    }
  }

  async findClosure(
    userId: number,
    suppliedId: string,
    suppliedKey: string,
  ): Promise<ClosureResult> {
    const orderId = parseOrderId(suppliedId);
    if (!isUUID(suppliedKey)) throw new BadRequestException('Operation key must be a UUID');
    const saved = await this.prisma.client.orderClosureOperation.findUnique({
      where: { userId_scope_key: { userId, scope: closureScope, key: suppliedKey.toLowerCase() } },
    });
    if (!saved || saved.orderId !== orderId) {
      throw new NotFoundException('Order closure operation not found');
    }
    return { ...replayClosure(saved, saved.requestHash), statusCode: 200 };
  }

  async close(
    userId: number,
    suppliedId: string,
    input: CloseOrderDto,
    suppliedKey: string | undefined,
  ): Promise<ClosureResult> {
    const orderId = parseOrderId(suppliedId);
    if (typeof suppliedKey !== 'string' || !isUUID(suppliedKey)) {
      throw new BadRequestException('Idempotency-Key must be a UUID');
    }
    const key = suppliedKey.toLowerCase();
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ orderId: Number(orderId), closePrice: input.closePrice }))
      .digest('hex');
    const where = { userId_scope_key: { userId, scope: closureScope, key } };
    // Replay wins over the current order state. A successful old response is
    // historical and must remain identical after the order has become closed.

    const write = { entity: 'operation' as 'operation' | 'closure' | 'result' };
    let changed = false;
    try {
      const result = await this.prisma.client.$transaction(async (tx) => {
        const row = await tx.order.findUnique({
          where: { userId_id: { userId, id: orderId } },
          select: orderSelect,
        });
        if (!row) throw new NotFoundException('Order not found');
        const existing = await tx.orderClosureOperation.findUnique({ where });
        if (existing) return replayClosure(existing, requestHash);
        await tx.orderClosureOperation.create({
          data: { userId, scope: closureScope, key, requestHash },
        });
        const subMillisecondTimes = await tx.$queryRaw<{ id: bigint }[]>`
          SELECT id FROM public.orders WHERE id = ${orderId} AND user_id = ${userId}
          AND open_time <> date_trunc('milliseconds', open_time)
        `;
        if (subMillisecondTimes.length) invalidOrder();

        // The PK on order_id is the concurrency guard. Two different operation
        // keys may reach this insert together, but only one closure can commit.
        write.entity = 'closure';
        const closure = await tx.orderClosure.create({
          data: {
            orderId,
            userId,
            closePrice: new Prisma.Decimal(input.closePrice.toString()),
            closeTime: new Date(),
          },
          select: { closePrice: true, closeTime: true },
        });
        write.entity = 'result';
        const body = { data: { ...toClosedOrder({ ...row, closure }) } };
        await tx.orderClosureOperation.update({
          where,
          data: { orderId, statusCode: 201, responseBody: body },
        });
        changed = true;
        return { statusCode: 201, body };
      });
      if (changed) this.changed(userId);
      return result;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        // A key conflict and an order conflict have different meanings. Inspect
        // the durable key first, outside the rolled-back transaction.
        const saved = await this.prisma.client.orderClosureOperation.findUnique({ where });
        if (saved) return replayClosure(saved, requestHash);
        // Only a uniqueness error from the closure insert means another key
        // closed this order. Do not relabel unrelated database errors.
        if (write.entity === 'closure') orderAlreadyClosed();
      }
      throw error;
    }
  }

  async list(userId: number, status?: string): Promise<{ data: (Order | ClosedOrder)[] }> {
    if (status !== undefined && typeof status !== 'string') {
      throw new BadRequestException('status must be open or closed');
    }
    const normalizedStatus = status?.toLowerCase();
    if (
      normalizedStatus !== undefined &&
      normalizedStatus !== 'open' &&
      normalizedStatus !== 'closed'
    ) {
      throw new BadRequestException('status must be open or closed');
    }
    const closed = normalizedStatus === 'closed';

    const orders = await this.prisma.client.$transaction(
      async (tx) => {
        // Prisma Date has millisecond precision; inspect the stored timestamp
        // before conversion. Both reads must see the same PostgreSQL snapshot.
        const subMillisecondTimes = await tx.$queryRaw<{ id: bigint }[]>`
          SELECT o.id FROM public.orders o
          LEFT JOIN public.order_closures c ON c.order_id = o.id
          WHERE o.user_id = ${userId} AND ${closed ? Prisma.sql`c.order_id IS NOT NULL` : Prisma.sql`c.order_id IS NULL`}
          AND (o.open_time <> date_trunc('milliseconds', o.open_time)
               OR c.close_time <> date_trunc('milliseconds', c.close_time))
          LIMIT 1
        `;
        if (subMillisecondTimes.length) invalidOrder();
        return tx.order.findMany({
          select: closedOrderSelect,
          where: { userId, closure: closed ? { isNot: null } : { is: null } },
          // Show new rows first, newest ID first, then preserve the snapshot's
          // original order. displayOrder is internal and never enters JSON.
          orderBy: [{ displayOrder: { sort: 'asc', nulls: 'first' } }, { id: 'desc' }],
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return {
      data: orders.map((row) => (closed ? toClosedOrder(row) : toOrder(row))),
    };
  }
}
