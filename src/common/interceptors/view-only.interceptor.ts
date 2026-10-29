import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';

/**
 * Refuses every state-changing request made by a view-only account.
 *
 * Why an interceptor and not a guard: global guards run BEFORE route-level
 * guards, so JwtAuthGuard hasn't populated `req.user` yet and the check would
 * silently never fire. Interceptors run after guards, so the user is there.
 *
 * Why global rather than a decorator on write endpoints: a decorator has to be
 * remembered on every endpoint added from now on, and the one that gets
 * forgotten is the hole. Filtering on the HTTP method covers the whole API,
 * including code not yet written.
 */

// Everything that cannot change server state.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Two exceptions, both about the session rather than the data: a view-only
// user must still be able to sign out and to refresh their own token.
const ALLOWED_WRITES = ['/auth/logout', '/auth/refresh'];

@Injectable()
export class ViewOnlyInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const req = context.switchToHttp().getRequest();

    // No user (public route, or auth failed) → nothing to restrict here;
    // the real auth guards handle that.
    if (!req?.user?.isViewOnly) return next.handle();

    if (SAFE_METHODS.has(req.method)) return next.handle();

    // `endsWith` rather than `startsWith`: the API is served under a global
    // prefix, so matching the tail keeps this correct if the prefix changes.
    const path: string = req.path ?? req.url ?? '';
    if (ALLOWED_WRITES.some((p) => path.endsWith(p))) return next.handle();

    throw new ForbiddenException(
      'This is a view-only account. It can look at records but cannot create or change anything.',
    );
  }
}
