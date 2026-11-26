import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthController } from './auth.controller';
import { positiveInteger } from './auth.config';
import { SessionGuard } from './session.guard';
import { SessionService } from './session.service';

function clientKey(req: Request): string {
  return ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? '');
}

@Module({
  imports: [PrismaModule],
  controllers: [AuthController],
  providers: [SessionService, SessionGuard],
  exports: [SessionService, SessionGuard],
})
export class AuthModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    const perLogin = positiveInteger('LOGIN_MAX_ATTEMPTS', 10);
    const perIp = positiveInteger('LOGIN_MAX_ATTEMPTS_PER_IP', Math.max(50, perLogin + 1));
    if (perIp <= perLogin)
      throw new Error('LOGIN_MAX_ATTEMPTS_PER_IP must exceed LOGIN_MAX_ATTEMPTS');
    const options = {
      windowMs: positiveInteger('LOGIN_WINDOW_SECONDS', 900) * 1000,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: {
        statusCode: 429,
        message: 'Too many login attempts',
        error: 'Too Many Requests',
      },
    } as const;
    consumer
      .apply(
        rateLimit({ ...options, limit: perIp, keyGenerator: clientKey, identifier: 'login-ip' }),
        rateLimit({
          ...options,
          limit: perLogin,
          identifier: 'login-ip-and-login',
          keyGenerator: (req) => {
            const login = (req.body as { login?: unknown } | undefined)?.login;
            // Match the exact login used by the account lookup and group malformed inputs by IP.
            return JSON.stringify([
              clientKey(req),
              typeof login === 'string' && login.length <= 128 ? login : null,
            ]);
          },
          skipSuccessfulRequests: true,
        }),
      )
      .forRoutes({ path: 'auth/login', method: RequestMethod.POST });
  }
}
