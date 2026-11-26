import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { IsString, MaxLength } from 'class-validator';
import { verify } from 'argon2';
import type { Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { AllowAnonymous, CheckExpectedSessionOwner, SessionGuard } from './session.guard';
import { SessionRequest, SessionService } from './session.service';

class LoginDto {
  @IsString() @MaxLength(128) login!: string;
  @IsString() @MaxLength(256) password!: string;
}

// Unknown logins go through the same Argon2id verification cost.
const dummyHash =
  '$argon2id$v=19$m=65536,t=3,p=4$DbG0zK3OMZ3aeQbc/Ck82w$qbsqleDDqh38G/QJR30RdXlnibY+QvGJMTzaV+qGrHU';

@Controller('auth')
@UseGuards(SessionGuard)
export class AuthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
  ) {}

  @Get('csrf')
  @AllowAnonymous()
  async csrf(@Req() req: SessionRequest, @Res({ passthrough: true }) res: Response) {
    if (!req.authSession) await this.sessions.issue(req, res, null);
    return { token: req.sessionCsrf, userId: req.authSession?.user?.id ?? null };
  }

  @Post('login')
  @HttpCode(200)
  @AllowAnonymous()
  async login(
    @Body() input: LoginDto,
    @Req() req: SessionRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.prisma.client.user.findUnique({ where: { login: input.login } });
    const matches = await verify(user?.passwordHash ?? dummyHash, input.password);
    if (!matches || !user) throw new UnauthorizedException('Invalid login or password');
    await this.sessions.issue(req, res, user.id);
    return { id: user.id, login: user.login };
  }

  @Get('me')
  me(@Req() req: SessionRequest, @Res({ passthrough: true }) res: Response) {
    res.set('X-Session-Expires-At', String(req.authSession!.expiresAt.getTime()));
    return req.authSession!.user;
  }

  @Post('logout')
  @HttpCode(204)
  @CheckExpectedSessionOwner()
  logout(@Req() req: SessionRequest, @Res({ passthrough: true }) res: Response) {
    return this.sessions.logout(req, res);
  }
}
