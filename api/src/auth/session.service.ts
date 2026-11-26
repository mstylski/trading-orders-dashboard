import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { parse } from 'cookie';
import { csrfSync } from 'csrf-sync';
import type { Request, Response } from 'express';
import { createHmac, randomBytes } from 'node:crypto';
import { SESSION_COOKIE_NAME } from '../../contracts/session-cookie';
import { PrismaService } from '../prisma/prisma.service';
import { authConfig } from './auth.config';

export interface SessionRequest extends Request {
  authSession?: {
    digest: string;
    user: { id: number; login: string } | null;
    expiresAt: Date;
  };
  sessionCsrf?: string;
}

const csrf = csrfSync({
  size: 32,
  getTokenFromRequest: (req) => req.get('X-CSRF-Token'),
  getTokenFromState: (req: SessionRequest) => req.sessionCsrf,
  storeTokenInState: (req: SessionRequest, token) => {
    req.sessionCsrf = token ?? undefined;
  },
});

@Injectable()
export class SessionService {
  private readonly config = authConfig();
  private readonly cookie = {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: this.config.secure,
  } as const;
  constructor(private readonly prisma: PrismaService) {}

  async read(req: SessionRequest): Promise<void> {
    const token = parse(req.headers.cookie ?? '')[SESSION_COOKIE_NAME];
    if (!token || !/^[\w-]{43}$/.test(token)) return;
    const row = await this.prisma.client.session.findUnique({
      where: { digest: this.digest(token), expiresAt: { gt: new Date() } },
      select: {
        digest: true,
        csrfToken: true,
        expiresAt: true,
        user: { select: { id: true, login: true } },
      },
    });
    if (row) {
      req.authSession = { digest: row.digest, expiresAt: row.expiresAt, user: row.user };
      req.sessionCsrf = row.csrfToken;
    }
  }

  checkWrite(req: SessionRequest): void {
    if (!this.config.origins.has(req.get('Origin') ?? '') || !csrf.isRequestValid(req)) {
      throw new ForbiddenException('Invalid request origin or CSRF token');
    }
  }

  async issue(req: SessionRequest, res: Response, userId: number | null): Promise<void> {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    // HTTP Expires has whole-second precision. Both sides use the same instant.
    const expiresAt = new Date((Math.floor(now.getTime() / 1000) + this.config.ttl) * 1000);
    const data = {
      digest: this.digest(token),
      expiresAt,
      userId,
      csrfToken: csrf.generateToken(req, true),
    };
    await this.prisma.client.$transaction(async (tx) => {
      if (req.authSession) {
        const old = await tx.session.deleteMany({
          where: { digest: req.authSession.digest, expiresAt: { gt: now } },
        });
        if (!old.count) throw new UnauthorizedException();
      }
      await tx.session.deleteMany({ where: { expiresAt: { lte: now } } });
      await tx.session.create({ data, select: { digest: true } });
    });
    res.cookie(SESSION_COOKIE_NAME, token, { ...this.cookie, expires: expiresAt });
    if (userId !== null) res.set('X-Session-Expires-At', String(expiresAt.getTime()));
  }

  async logout(req: SessionRequest, res: Response): Promise<void> {
    const revoked = await this.prisma.client.session.deleteMany({
      where: { digest: req.authSession!.digest },
    });
    if (!revoked.count) throw new UnauthorizedException();
    res.clearCookie(SESSION_COOKIE_NAME, this.cookie);
  }

  private digest(token: string): string {
    return createHmac('sha256', this.config.secret).update(token).digest('hex');
  }
}
