import { ExecutionContext, Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

/**
 * Registered globally (see app.module.ts), so every route requires a token
 * unless it is explicitly marked `@Public()`.
 *
 * The per-controller `@UseGuards(JwtAuthGuard, RolesGuard)` declarations are
 * left in place. They are now redundant for authentication but still bring
 * RolesGuard, and removing 40-odd of them would be a large diff whose only
 * effect is to make a future reader wonder where the roles went.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  canActivate(context: ExecutionContext) {
    // HTTP only. Passport's AuthGuard reads the bearer token off
    // `request.headers.authorization`, and for a websocket context
    // switchToHttp().getRequest() is undefined — so running it against a
    // gateway message throws "Cannot read properties of undefined (reading
    // 'authorization')" and every send fails.
    //
    // Nest 10 never routed gateway messages through an APP_GUARD, so this was
    // invisible until the upgrade to 12, where it is. Found by sending a real
    // chat message: the optimistic bubble appeared in the UI while nothing
    // reached the database.
    //
    // Websockets are NOT left unauthenticated by this: the gateway verifies
    // the JWT itself at connection time (verifySocketAuth reads
    // handshake.auth.token, disconnects on failure) and every handler resolves
    // the sender through PresenceService rather than trusting the payload.
    if (context.getType() !== 'http') return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    return super.canActivate(context);
  }
}
