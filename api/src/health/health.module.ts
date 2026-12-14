import { Controller, Get, Module, ServiceUnavailableException } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { eventLog } from '../../contracts/observability.server';

@Controller('health')
class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    try {
      // Pool acquisition and SQL are bounded by DATABASE_TIMEOUTS.
      await this.prisma.client.$queryRaw`SELECT 1`;
      return { status: 'ok' };
    } catch {
      eventLog('api', 'warn', 'readiness_failed');
      throw new ServiceUnavailableException('Not ready');
    }
  }
}

@Module({ imports: [PrismaModule], controllers: [HealthController] })
export class HealthModule {}
