import { ArgumentsHost, Catch, ExceptionFilter, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { Prisma } from '../../prisma/generated/client';

@Catch(
  Prisma.PrismaClientKnownRequestError,
  Prisma.PrismaClientUnknownRequestError,
  Prisma.PrismaClientInitializationError,
  Prisma.PrismaClientValidationError,
  Prisma.PrismaClientRustPanicError,
)
export class PrismaExceptionFilter implements ExceptionFilter {
  catch(error: Error, host: ArgumentsHost): void {
    // Driver messages can include SQL parameters or an entire failed row.
    Logger.error(
      error instanceof Prisma.PrismaClientKnownRequestError ? error.code : error.name,
      'Database',
    );
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(500)
      .json({ statusCode: 500, message: 'Internal server error' });
  }
}
