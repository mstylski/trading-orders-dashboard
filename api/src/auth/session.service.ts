import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { csrfSync } from 'csrf-sync';
import type { Request, Response } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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

export type PrivateSession = NonNullable<SessionRequest['authSession']> & {
  user: { id: number; login: string };
};

export class SocketAuthenticationError extends Error {
  readonly data: { code: string };
  constructor(code: string) {
    super(code);
    this.data = { code };
  }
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
  private readonly revoked = new Set<(digest: string) => void>();
  private readonly config = authConfig();
  private readonly cookie = {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: this.config.secure,
  } as const;
  constructor(private readonly prisma: PrismaService) {}

  async read(req: SessionRequest): Promise<void> {
    const row = await this.readCookie(req.headers.cookie);
    if (row) {
      req.authSession = { digest: row.digest, expiresAt: row.expiresAt, user: row.user };
      req.sessionCsrf = row.csrfToken;
    }
  }

  private async readCookie(cookie: string | undefined) {
    const { parseCookie } = await import('cookie');
    const token = parseCookie(cookie ?? '')[SESSION_COOKIE_NAME];
    if (!token || !/^[\w-]{43}$/.test(token)) return;
    return this.prisma.client.session.findUnique({
      where: { digest: this.digest(token), expiresAt: { gt: new Date() } },
      select: {
        digest: true,
        csrfToken: true,
        expiresAt: true,
        user: { select: { id: true, login: true } },
      },
    });
  }

  async authenticateSocket(
    cookie: string | undefined,
    origin: string | undefined,
    csrfToken: unknown,
    expectedOwnerId: unknown,
  ): Promise<PrivateSession> {
    if (!this.config.origins.has(origin ?? ''))
      throw new SocketAuthenticationError('ORIGIN_FORBIDDEN');
    const row = await this.readCookie(cookie);
    if (!row?.user) throw new SocketAuthenticationError('UNAUTHENTICATED');
    if (
      typeof csrfToken !== 'string' ||
      Buffer.byteLength(csrfToken) !== Buffer.byteLength(row.csrfToken) ||
      !timingSafeEqual(Buffer.from(csrfToken), Buffer.from(row.csrfToken))
    )
      throw new SocketAuthenticationError('CSRF_INVALID');
    if (expectedOwnerId !== undefined && expectedOwnerId !== row.user.id)
      throw new SocketAuthenticationError('AUTH_CONTEXT_CHANGED');
    return { digest: row.digest, expiresAt: row.expiresAt, user: row.user };
  }

  async isCurrent(session: PrivateSession): Promise<boolean> {
    return !!(await this.prisma.client.session.findUnique({
      where: {
        digest: session.digest,
        userId: session.user.id,
        expiresAt: { gt: new Date() },
      },
      select: { digest: true },
    }));
  }

  onRevoked(listener: (digest: string) => void): () => void {
    this.revoked.add(listener);
    return () => this.revoked.delete(listener);
  }

  private notifyRevoked(digest: string): void {
    for (const listener of this.revoked) {
      try {
        listener(digest);
      } catch {
        /* Session revocation is already durable. */
      }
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
    if (req.authSession) this.notifyRevoked(req.authSession.digest);
    res.cookie(SESSION_COOKIE_NAME, token, { ...this.cookie, expires: expiresAt });
    if (userId !== null) res.set('X-Session-Expires-At', String(expiresAt.getTime()));
  }

  async logout(req: SessionRequest, res: Response): Promise<void> {
    const revoked = await this.prisma.client.session.deleteMany({
      where: { digest: req.authSession!.digest },
    });
    if (!revoked.count) throw new UnauthorizedException();
    this.notifyRevoked(req.authSession!.digest);
    res.clearCookie(SESSION_COOKIE_NAME, this.cookie);
  }

  private digest(token: string): string {
    return createHmac('sha256', this.config.secret).update(token).digest('hex');
  }
}
