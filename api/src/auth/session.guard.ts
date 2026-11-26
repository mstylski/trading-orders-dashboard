import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SessionRequest, SessionService } from './session.service';

const anonymous = Symbol('anonymous session');
const expectedOwnerHeader = Symbol('expected owner header');
export const AllowAnonymous = () => SetMetadata(anonymous, true);
export const CheckExpectedOrderOwner = () =>
  SetMetadata(expectedOwnerHeader, 'X-Expected-Order-Owner');
export const CheckExpectedSessionOwner = () =>
  SetMetadata(expectedOwnerHeader, 'X-Expected-Session-Owner');
export const UserId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext) =>
    ctx.switchToHttp().getRequest<SessionRequest>().authSession!.user!.id,
);

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<SessionRequest>();
    await this.sessions.read(req);
    const user = req.authSession?.user;
    if (!user && !this.reflector.get(anonymous, context.getHandler()))
      throw new UnauthorizedException();
    const header = this.reflector.getAllAndOverride<string | undefined>(expectedOwnerHeader, [
      context.getHandler(),
      context.getClass(),
    ]);
    const expectedOwner = header === undefined ? undefined : req.get(header);
    if (expectedOwner !== undefined && expectedOwner !== String(user?.id)) {
      throw new UnauthorizedException();
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) this.sessions.checkWrite(req);
    return true;
  }
}
