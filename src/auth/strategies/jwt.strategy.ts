import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaClient, UserRole } from '@prisma/client';
import { loadDepartmentTree, effectiveDepartmentIds, expandWithDescendants, expandWithAncestors } from '../../common/utils/department-tree.util';
import { isRevoked } from '../revocation.store';
import { isSessionRevoked } from '../session-validity.util';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private prisma: PrismaClient) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: process.env.JWT_SECRET,
      // Keep raw payload (jti, exp) accessible via req.user for the logout endpoint.
      passReqToCallback: true,
    });
  }

  async validate(req: any, payload: any) {
    // Refuse access tokens that have been explicitly revoked (logout) or
    // refresh tokens being mistakenly sent as bearer tokens.
    if (payload.type === 'refresh') {
      throw new UnauthorizedException('Refresh token used as access token');
    }
    if (isRevoked(payload.jti)) {
      throw new UnauthorizedException('Token has been revoked');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: {
        department: true,
        adminDepartments: {
          include: { department: true }
        }
      }
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    // Disabled/removed accounts must lose access immediately — not only at
    // next login/refresh. Previously the access token kept working for its
    // full ~15-min life after a deactivate/delete.
    if (user.deletedAt) {
      throw new UnauthorizedException('Account no longer exists');
    }
    if (user.isActive === false) {
      throw new UnauthorizedException('Account is deactivated');
    }

    // Session kill-switch: reject any token minted before the user's
    // sessionsValidFrom (bumped on deactivate/delete/password-reset). Durable
    // across restarts and instances, unlike the in-memory logout revocation.
    // `iat` is in seconds; sessionsValidFrom is a timestamp.
    if (isSessionRevoked(payload.iat, user.sessionsValidFrom)) {
      throw new UnauthorizedException('Session has been invalidated — please sign in again');
    }

    // Expand department assignments down the hierarchy before anything else
    // sees them. Every scoping helper reads `user.adminDepartments`, so doing
    // it here means ~70 existing call sites gain inheritance without change,
    // and none of them can accidentally skip it.
    //
    // Only ADMIN and LAB carry these assignments; everyone else is untouched
    // and pays nothing. `department.name` is preserved on the rows that
    // already had it (the UI reads it) and left undefined on rows that only
    // exist because a parent was assigned.
    if (user.role === UserRole.ADMIN || user.role === UserRole.LAB) {
      const assignments = (user as any).adminDepartments ?? [];
      if (assignments.length) {
        const tree = await loadDepartmentTree(this.prisma);
        const effective = effectiveDepartmentIds(assignments, tree);
        const byId = new Map(assignments.map((a: any) => [a.departmentId, a]));
        (user as any).adminDepartments = effective.map(
          (departmentId) => byId.get(departmentId) ?? { departmentId, userId: user.id },
        );
      }
    }

    // A manager's own-department scope expands down the tree, for the same
    // reason: a request raised in a sub-department must appear on their queue,
    // not just be approvable by them. MANAGER only — a plain user stays
    // pinned to their own department.
    if (user.role === UserRole.MANAGER && user.departmentId) {
      const tree = await loadDepartmentTree(this.prisma);
      (user as any).scopedDepartmentIds = expandWithDescendants([user.departmentId], tree);
    }

    // The other direction: this person's department plus everything ABOVE it.
    //
    // A sub-team is part of its parent department, so its people need the
    // parent's stores. Without this a user placed in "3D PRINTING" (a child of
    // Hardware) saw none of Hardware's 224 dept-only items — every screen said
    // "Hardware", the item said "Hardware", and it was invisible. Managers had
    // the opposite half of the tree and users had neither.
    //
    // Attached for ANYONE with a department, and consumed only where it is
    // right to: inventory visibility. Paperwork scoping (indents, requests,
    // BOMs) deliberately does NOT read it — a sub-team should draw on the
    // parent's shelves without also reading the parent's requests.
    //
    // Costs nothing for a top-level department: the chain is just [self].
    if (user.departmentId) {
      const tree = await loadDepartmentTree(this.prisma);
      (user as any).departmentAncestorIds = expandWithAncestors([user.departmentId], tree);
    }

    // Stash the JWT claims on the request so /auth/logout can revoke them.
    if (req) req.tokenClaims = { jti: payload.jti, exp: payload.exp };
    return user;
  }
}
