import { UserRole } from '@prisma/client';

/**
 * Roles that cannot be *added* as a responsible / accountable person on a
 * component request, indent, or BOM list.
 *
 *  - SUPER_ADMIN — system oversight account, not a person held accountable.
 *  - LAB — read-only viewer (lab cabin dashboards); can't act on an item.
 *  - PROCUREMENT / INVENTORY / FINANCE / ASSOCIATE_FINANCE — global operational
 *    roles that run process steps rather than own the item.
 *
 * Only USER / MANAGER / ADMIN can be named accountable.
 *
 * IMPORTANT: an item's own creator is ALWAYS allowed to be accountable for
 * what they raised, even if their role is in this list (a LAB or PROCUREMENT
 * user creating an indent is auto-added as "Me"). Callers must OR-in the
 * creator's id alongside this role filter — see requests / indents / bom-lists
 * services. Keep this list in sync with the frontend picker
 * (UserMultiSelect.tsx → NON_ASSIGNABLE_ROLES).
 */
export const NON_ASSIGNABLE_RESPONSIBLE_ROLES: UserRole[] = [
  UserRole.SUPER_ADMIN,
  UserRole.LAB,
  UserRole.PROCUREMENT,
  UserRole.INVENTORY,
  UserRole.FINANCE,
  UserRole.ASSOCIATE_FINANCE,
];
