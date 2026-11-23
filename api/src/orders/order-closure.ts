import { BadRequestException, ConflictException } from '@nestjs/common';
import { ApiErrorCode } from '../../contracts/api-error-code';
import { Prisma } from '../../prisma/generated/client';
import { invalidOrder } from './invalid-order';
import { ClosureResult } from './order.models';

export const closureScope = 'POST /orders/:id/close';

export function parseOrderId(value: string): bigint {
  // Orders are PostgreSQL BIGINTs exposed as safe positive JSON numbers.
  // Leading zeroes are allowed and normalized before hashing.
  if (!/^\d+$/.test(value))
    throw new BadRequestException('Order id must be a positive safe integer');
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new BadRequestException('Order id must be a positive safe integer');
  }
  return BigInt(id);
}

export function orderAlreadyClosed(): never {
  throw new ConflictException({
    statusCode: 409,
    code: ApiErrorCode.OrderAlreadyClosed,
    message: 'Order has already been closed',
  });
}

export function replayClosure(
  saved: { requestHash: string; statusCode: number | null; responseBody: Prisma.JsonValue },
  requestHash: string,
): ClosureResult {
  if (saved.requestHash !== requestHash) {
    throw new ConflictException({
      statusCode: 409,
      code: ApiErrorCode.IdempotencyKeyReused,
      message: 'Idempotency-Key was already used with a different request',
    });
  }
  if (saved.statusCode === null || saved.responseBody === null) invalidOrder();
  return {
    statusCode: saved.statusCode,
    body: saved.responseBody as unknown as ClosureResult['body'],
  };
}
