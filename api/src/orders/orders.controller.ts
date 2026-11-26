import { CheckExpectedOrderOwner, SessionGuard, UserId } from '../auth/session.guard';
import { Body, Controller, Get, Headers, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { CreateOrderDto } from './create-order.dto';
import { CloseOrderDto } from './close-order.dto';
import { OrdersService } from './orders.service';

@Controller()
@UseGuards(SessionGuard)
@CheckExpectedOrderOwner()
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get('orders')
  getOrders(@UserId() userId: number, @Query('status') status?: string) {
    return this.orders.list(userId, status);
  }

  @Get('orders/operations/:key')
  async getCreationResult(
    @UserId() userId: number,
    @Param('key') key: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.orders.findCreation(userId, key);
    response.status(result.statusCode);
    return result.body;
  }

  @Post('orders')
  async createOrder(
    @UserId() userId: number,
    @Body() input: CreateOrderDto,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.orders.create(userId, input, key);
    response.status(result.statusCode);
    return result.body;
  }

  @Get('orders/:id/close/operations/:key')
  async getClosureResult(
    @UserId() userId: number,
    @Param('id') id: string,
    @Param('key') key: string,
  ) {
    const result = await this.orders.findClosure(userId, id, key);
    return result.body;
  }

  @Post('orders/:id/close')
  async closeOrder(
    @UserId() userId: number,
    @Param('id') id: string,
    @Body() input: CloseOrderDto,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.orders.close(userId, id, input, key);
    response.status(result.statusCode);
    return result.body;
  }
}
