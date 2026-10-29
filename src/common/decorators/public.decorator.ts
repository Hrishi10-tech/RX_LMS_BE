import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

/**
 * Marks a route as reachable WITHOUT a token.
 *
 * Exists because authentication became default-on. Before that it was applied
 * per controller with `@UseGuards(JwtAuthGuard, RolesGuard)`, which was airtight
 * in the sense that every controller happened to carry it — and one new
 * controller written without it would have been open, with nothing to catch it.
 * This file already made that argument once, about ViewOnlyInterceptor: "a
 * per-endpoint decorator is one forgotten annotation away from a hole."
 *
 * Inverting it means a forgotten annotation now fails CLOSED: the route 401s
 * and someone notices immediately, rather than being readable by anyone.
 *
 * Every use of this is a deliberate exception and should say why.
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
