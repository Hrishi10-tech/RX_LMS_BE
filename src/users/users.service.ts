import { Injectable, ForbiddenException, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaClient, UserRole, Prisma, NotificationType } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { BCRYPT_ROUNDS } from '../common/config/thresholds';
import * as bcrypt from 'bcrypt';
import { CreateUserDto } from './dto';
import { getAdminDepartmentIds } from '../common/utils/department-scope.util';
import { managerScopeUserWhere, managersCoveringUser } from '../common/utils/manager-scope.util';
import { planRoleChange, REPORTING_ROLES } from './role-change.util';
import { expandWithDescendants, loadDepartmentTree } from '../common/utils/department-tree.util';
import { departmentAdminIds } from '../common/utils/department-admins.util';
import { TakeoverService } from './takeover.service';
import { ROLE_HOME } from '../common/config/role-home-departments';
import { stripUserSecrets } from '../common/utils/strip-user-secrets.util';
import { AUTH_USER_SELECT } from '../common/utils/safe-user-select.util';
import { ApprovalHistoryService } from '../approval-history';
import { NotificationsService } from '../notifications/notifications.service';
import { VaultCryptoService } from '../integrations';
import { CommunicationGateway } from '../communication/gateway';

/** Role → the wording people actually use, for notification copy. */
const ROLE_LABELS: Record<string, string> = {
  SUPER_ADMIN: 'Super Admin',
  ADMIN: 'Admin',
  MANAGER: 'Manager',
  USER: 'User',
  LAB: 'Lab Viewer',
  PROCUREMENT: 'Procurement',
  INVENTORY: 'Inventory',
  FINANCE: 'Finance',
  ASSOCIATE_FINANCE: 'Associate Finance',
};

/**
 * Names must look like real human names — letters from ANY script (Unicode
 * \p{L}), plus spaces / dots / hyphens / apostrophes so "Mary-Jane",
 * "O'Brien", and "Mr. Smith" all pass. The first character must be a letter,
 * which blocks pure numbers (e.g. "543534534"), pure symbols ("^%$^$"),
 * leading whitespace, and blank. Returns the trimmed value on success;
 * throws BadRequestException with a clear message otherwise.
 */
function validateUserName(raw: any, label = 'name'): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new BadRequestException(`${label} cannot be blank.`);
  if (trimmed.length < 2) throw new BadRequestException(`${label} must be at least 2 characters.`);
  if (trimmed.length > 120) throw new BadRequestException(`${label} must be 120 characters or fewer.`);
  // Digits and & are allowed AFTER the leading letter. The leading-letter rule
  // is what actually blocks the junk this guards against ("543534534",
  // "^%$^$", blank, leading whitespace), and the narrow character class was
  // incidental — it rejected legitimate account names like "Bay 3 Terminal"
  // and "R & D Lab Terminal" with a message that didn't hint at the cause.
  if (!/^\p{L}[\p{L}\p{N}\s.'&-]*$/u.test(trimmed)) {
    throw new BadRequestException(
      `${label} must start with a letter and can contain letters, numbers, spaces, hyphens, apostrophes, dots or &.`,
    );
  }
  return trimmed;
}

@Injectable()
export class UsersService {
  /** How long a Finance user may reverse a promotion they made. Long enough to
   *  notice a misclick, short enough that it is not a standing power over a
   *  colleague. */
  private static readonly FINANCE_UNDO_WINDOW_MS = 3 * 60_000;

  constructor(
    private prisma: PrismaClient,
    private approvalHistory: ApprovalHistoryService,
    private notifications: NotificationsService,
    private crypto: VaultCryptoService,
    private takeovers: TakeoverService,
    private gateway: CommunicationGateway,
  ) {}

  /**
   * Build the AES-GCM side-copy of a password an admin has just chosen, so the
   * users page can show them the credential they issued.
   *
   * Returns the exact Prisma field set for a write. Also stamps who set it and
   * clears `visiblePasswordSelfChangedAt`, because an admin issuing a new
   * password supersedes whatever the user had picked for themselves — leaving
   * that flag set would make the page claim "changed by the user" about a
   * password the admin is looking straight at.
   */
  private visiblePasswordFields(plaintext: string, setByName: string) {
    const { encrypted, iv, authTag } = this.crypto.encrypt(plaintext);
    return {
      visiblePasswordEnc: encrypted,
      visiblePasswordIv: iv,
      visiblePasswordAuthTag: authTag,
      visiblePasswordSetByName: setByName,
      visiblePasswordSetAt: new Date(),
      visiblePasswordSelfChangedAt: null,
    };
  }

  /**
   * Creates a new user based on the caller's role permissions.
   * @param currentUser The user making the request.
   * @param createUserDto User details.
   */
  async create(currentUser: AuthenticatedUser, createUserDto: CreateUserDto) {
    // Role-based logic
    if (currentUser.role === UserRole.ADMIN) {
      // ADMIN can only mint department-bound roles — MANAGER and USER. The
      // cross-department roles (LAB / INVENTORY / PROCUREMENT / FINANCE) and
      // ADMIN / SUPER_ADMIN are reserved for SUPER_ADMIN, since they bypass
      // department scoping and a department admin shouldn't be able to grant
      // global read access to their employees.
      const adminCanCreate: UserRole[] = [UserRole.MANAGER, UserRole.USER];
      if (!createUserDto.role || !adminCanCreate.includes(createUserDto.role)) {
        throw new ForbiddenException('Admins can only create MANAGER and USER accounts. Lab and cross-department roles must be created by a Super Admin.');
      }
      if (!createUserDto.departmentId) {
        throw new BadRequestException('Department ID is required for non-admin creation.');
      }

      const allowedDepts = getAdminDepartmentIds(currentUser) ?? [];
      if (!allowedDepts.includes(createUserDto.departmentId)) {
        throw new ForbiddenException('You can only create users in your own departments.');
      }
    } else if (currentUser.role === UserRole.MANAGER) {
      // Managers can add USER accounts in their own department. Every constraint
      // here is enforced server-side regardless of what the client sent — we
      // never trust the request body for role, dept, or managerId on this path,
      // because a crafted POST should never be able to escalate scope.
      if (!currentUser.departmentId) {
        throw new ForbiddenException('You need a department assigned before you can create users.');
      }
      if (createUserDto.role && createUserDto.role !== UserRole.USER) {
        throw new ForbiddenException('Managers can only create USER accounts.');
      }
      createUserDto.role = UserRole.USER;
      createUserDto.departmentId = currentUser.departmentId;
      // New user becomes a direct report of the creating manager — matches
      // the mental model ("users under them"). Multi-dept fields don't apply.
      createUserDto.managerId = currentUser.id;
      createUserDto.managerIds = undefined;
      createUserDto.adminDepartmentIds = undefined;
    } else if (currentUser.role === UserRole.FINANCE) {
      // Finance owns the Associate Finance relationship end to end — it decides
      // who assists with payments, delegates the queue to them, and takes it
      // back. Having to ask a Super Admin to mint the login was the one step in
      // that chain Finance couldn't do, so it can create exactly this one role.
      //
      // Every constraint is applied server-side rather than trusted from the
      // body: a crafted POST from a Finance session must not be able to mint an
      // ADMIN. Note the role is *forced*, not merely validated, so an absent or
      // wrong `role` can never fall through to something else.
      if (createUserDto.role && createUserDto.role !== UserRole.ASSOCIATE_FINANCE) {
        throw new ForbiddenException('Finance can only create Associate Finance logins.');
      }
      createUserDto.role = UserRole.ASSOCIATE_FINANCE;
      // ASSOCIATE_FINANCE is cross-departmental like FINANCE itself — it has no
      // home department and administers none. Blank these rather than passing
      // them through, or a body could attach admin rights to the new account.
      createUserDto.departmentId = undefined;
      createUserDto.adminDepartmentIds = undefined;
      createUserDto.pinnedDepartmentIds = undefined;
      createUserDto.managerId = undefined;
      createUserDto.managerIds = undefined;
      // Not a shared terminal login; refuse the flag rather than silently
      // dropping it, since a view-only AF would be unable to record payments
      // and the cause would be invisible.
      if (createUserDto.isViewOnly) {
        throw new BadRequestException('An Associate Finance login cannot be view-only — they need to record payments.');
      }
    } else if (currentUser.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('You do not have permission to create users.');
    }

    // Friendly pre-check so the UI gets a clear message instead of a generic 500.
    // Same name validator the update path uses — keeps every write path
    // (create modal + inline edit) on a single rule.
    createUserDto.name = validateUserName(createUserDto.name);
    // email is no longer a Prisma @unique field (we use a partial unique index
    // that excludes soft-deleted rows), so findFirst is the correct accessor.
    const existing = await this.prisma.user.findFirst({ where: { email: createUserDto.email } });
    if (existing) {
      throw new ConflictException(`A user with email "${createUserDto.email}" already exists.`);
    }

    const managerIds = (await this.resolveManagerIds(
      createUserDto, null, REPORTING_ROLES.includes(createUserDto.role as UserRole),
    )) ?? [];

    const passwordHash = await bcrypt.hash(createUserDto.password, BCRYPT_ROUNDS);

    try {
      const user = await this.prisma.$transaction(async (prisma) => {
        const newUser = await prisma.user.create({
          data: {
            email: createUserDto.email,
            password: passwordHash,
            name: createUserDto.name,
            role: createUserDto.role,
            departmentId: createUserDto.departmentId,
            labId: createUserDto.labId ?? null,
            isViewOnly: createUserDto.isViewOnly ?? false,
            // Whoever is creating this account chose the password and has to
            // pass it on to the person, so keep a readable copy for them to
            // look up later instead of only the one-way hash.
            ...this.visiblePasswordFields(createUserDto.password, currentUser.name),
          },
        });

        // ADMIN uses adminDepartments for the departments they have admin rights over.
        // LAB uses the same join table to record which departments this lab serves
        // (a single lab can serve multiple departments). The naming is historical —
        // semantically for LAB it's "departments-served", not "departments-administered".
        //
        // Safety net: if the caller sent only `departmentId` (legacy single-dept form
        // shape) without an `adminDepartmentIds` array, treat the primary dept as the
        // initial admin-dept assignment. Otherwise the freshly-created ADMIN would
        // have NO administered departments — surprising and wrong, because the form
        // clearly let the caller pick one.
        const isMultiDeptRole =
          createUserDto.role === UserRole.ADMIN || createUserDto.role === UserRole.LAB;
        const effectiveAdminDeptIds =
          createUserDto.adminDepartmentIds && createUserDto.adminDepartmentIds.length > 0
            ? createUserDto.adminDepartmentIds
            : (isMultiDeptRole && createUserDto.departmentId
                ? [createUserDto.departmentId]
                : []);

        if (isMultiDeptRole && effectiveAdminDeptIds.length > 0) {
          // includeSubDepartments defaults on; only ids the caller explicitly
          // pinned are restricted to exactly their own department.
          const pinnedOnCreate = new Set(createUserDto.pinnedDepartmentIds ?? []);
          await prisma.adminDepartment.createMany({
            data: effectiveAdminDeptIds.map(depId => ({
              userId: newUser.id,
              departmentId: depId,
              includeSubDepartments: !pinnedOnCreate.has(depId),
            })),
          });
        }

        if (managerIds.length) {
          await prisma.managerUser.createMany({
            data: managerIds.map((managerId) => ({ userId: newUser.id, managerId })),
          });
        }

        // Audit who created whom — knowing this is essential at scale
        // (300+ users): if a USER turns up in the wrong department or with
        // an unexpected manager, we need to trace it back to a specific
        // creator without grepping logs.
        await this.approvalHistory.logAction(
          prisma,
          'USER',
          newUser.id,
          'USER_CREATED',
          currentUser.id,
          `${currentUser.name} created ${newUser.name} (${newUser.email}, role=${newUser.role})`,
        );

        return newUser;
      });

      return stripUserSecrets(user);
    } catch (err) {
      // Catch a race-condition duplicate (another writer slipped in between the check above and the insert).
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = Array.isArray(err.meta?.target) ? err.meta!.target.join(', ') : String(err.meta?.target || 'field');
        throw new ConflictException(`A user with that ${target} already exists.`);
      }
      throw err;
    }
  }

  /**
   * Retrieves all users. Admins only see users in their scope.
   * @param currentUser User making the request.
   */
  async findAll(currentUser: AuthenticatedUser) {
    let whereCondition = {};
    
    if (currentUser.role === UserRole.ADMIN) {
      const deptIds = getAdminDepartmentIds(currentUser) ?? [];
      whereCondition = {
        departmentId: { in: deptIds },
      };
    } else if (currentUser.role === UserRole.MANAGER) {
        // Their team: reports plus their department, minus managers and admins.
        whereCondition = await managerScopeUserWhere(this.prisma, currentUser, { membersOnly: true });
    } else if (currentUser.role === UserRole.INVENTORY) {
        // Inventory can see all users for custodian assignment
        whereCondition = {};
    } else if (currentUser.role !== UserRole.SUPER_ADMIN) {
       throw new ForbiddenException('You do not have access to view all users.');
    }

    const users = await this.prisma.user.findMany({
      where: whereCondition,
      select: {
        id: true, email: true, name: true, role: true, departmentId: true, createdAt: true,
        // Active/deactivated status so the UI can badge retired accounts.
        isActive: true, deactivatedAt: true,
        // department/adminDepartments nested to {id,name} / {name}: the user
        // tables read only `.department.name` and (for admins) `ad.department.name`
        // + `ad.departmentId`. parentId/createdAt/updatedAt and the join-row
        // userId are unread — dropped.
        department: { select: { id: true, name: true } },
        labId: true,
        isViewOnly: true,
        lab: { select: { id: true, name: true } },
        adminDepartments: { select: { departmentId: true, includeSubDepartments: true, department: { select: { name: true } } } },
        managers: { select: { managerId: true } }
      },
    });

    return users;
  }

  /**
   * Paginated + filtered counterpart to `findAll`. Returns `{ items, total,
   * counts }` so the user-management page renders the table + tab badges in
   * a single round-trip. Orders by createdAt DESC. Always excludes
   * SUPER_ADMIN from the listed/counted set (admins manage admins below them,
   * not their peers above). Access scoping mirrors findAll.
   *
   *   - role         single-role filter (ADMIN/MANAGER/USER/...).
   *   - tab          'SPECIAL'  = cross-dept roles (LAB/PROCUREMENT/INVENTORY/
   *                  FINANCE/ASSOCIATE_FINANCE).
   *                  'STANDARD' = the admin "Standard Users & Lab Viewers"
   *                  table (USER + LAB). A tab wins over `role` if both set.
   *   - search       case-insensitive name OR email contains.
   *   - take / skip  pager (take capped at 100; default page size 10).
   */
  async findPaginated(
    currentUser: AuthenticatedUser,
    filters: { take?: number; skip?: number; role?: UserRole; tab?: string; search?: string },
  ) {
    // Access-scope WHERE (same as findAll), plus SUPER_ADMIN is always hidden.
    let baseWhere: any = { role: { not: UserRole.SUPER_ADMIN } };
    if (currentUser.role === UserRole.ADMIN) {
      const deptIds = getAdminDepartmentIds(currentUser) ?? [];
      baseWhere = { ...baseWhere, departmentId: { in: deptIds } };
    } else if (currentUser.role === UserRole.MANAGER) {
      // My Team: reports plus their department, minus managers and admins. Was
      // explicit links only — a manager whose people were never linked one by
      // one saw "My Team (0)".
      baseWhere = { ...baseWhere, ...(await managerScopeUserWhere(this.prisma, currentUser, { membersOnly: true })) };
    } else if (currentUser.role !== UserRole.INVENTORY && currentUser.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('You do not have access to view all users.');
    }

    // View-specific WHERE (tab/role/search layered on top of access scope).
    const SPECIAL_ROLES: UserRole[] = [
      UserRole.LAB, UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE,
    ];
    // The admin page's "Standard Users & Lab Viewers" table = USER + LAB.
    const STANDARD_ROLES: UserRole[] = [UserRole.USER, UserRole.LAB];
    const viewWhere: any = { ...baseWhere };
    if (filters.tab === 'SPECIAL') viewWhere.role = { in: SPECIAL_ROLES };
    else if (filters.tab === 'STANDARD') viewWhere.role = { in: STANDARD_ROLES };
    else if (filters.role) viewWhere.role = filters.role;
    const s = filters.search?.trim();
    if (s) {
      // Every word must match somewhere (name, email or department), so
      // "raj dhilip" and a double-spaced "Dhilip  Raj" both find Dhilip Raj —
      // the whole phrase used to have to appear verbatim.
      viewWhere.AND = s.split(/\s+/).filter(Boolean).map((w) => ({ OR: [
        { name: { contains: w, mode: 'insensitive' } },
        { email: { contains: w, mode: 'insensitive' } },
        { department: { name: { contains: w, mode: 'insensitive' } } },
      ] }));
    }

    const take = Math.min(Math.max(filters.take ?? 10, 1), 100);
    const skip = Math.max(filters.skip ?? 0, 0);

    const [items, total, allCount, adminCount, managerCount, userCount, specialCount, adminDeptRows] = await Promise.all([
      this.prisma.user.findMany({
        where: viewWhere,
        orderBy: { createdAt: 'desc' },
        take, skip,
        select: {
          id: true, email: true, name: true, role: true, departmentId: true, createdAt: true,
          // Active/deactivated status so the table can badge retired accounts.
          isActive: true, deactivatedAt: true,
          // Same nested trim as findAll — see note there.
          department: { select: { id: true, name: true } },
          labId: true,
          isViewOnly: true,
          lab: { select: { id: true, name: true } },
          adminDepartments: { select: { departmentId: true, includeSubDepartments: true, department: { select: { name: true } } } },
          managers: { select: { managerId: true } },
          // Report count — only meaningful on MANAGER rows; drives the demote
          // dialog's "manages N people" + whether reassignment is required.
          _count: { select: { managedUsers: true } },
          // Password-visibility state for the Super Admin users page. The
          // ciphertext is selected only to test it for null — it is replaced
          // with a boolean before this leaves the service (see the map below),
          // because the list must never carry credential material: 29 readable
          // passwords in one payload would sit in browser memory, the network
          // log and any error report. Revealing one is a separate, role-gated,
          // audit-logged call per row.
          visiblePasswordEnc: true,
          visiblePasswordSetByName: true,
          visiblePasswordSetAt: true,
          visiblePasswordSelfChangedAt: true,
        },
      }),
      this.prisma.user.count({ where: viewWhere }),
      this.prisma.user.count({ where: baseWhere }),
      this.prisma.user.count({ where: { ...baseWhere, role: UserRole.ADMIN } }),
      this.prisma.user.count({ where: { ...baseWhere, role: UserRole.MANAGER } }),
      this.prisma.user.count({ where: { ...baseWhere, role: UserRole.USER } }),
      this.prisma.user.count({ where: { ...baseWhere, role: { in: SPECIAL_ROLES } } }),
      // Admin coverage rollup — every dept-id any in-scope ADMIN administers.
      // Drives the "missing admin" audit banner; stays accurate across pages.
      // Only ACTIVE admins count as coverage: a department whose sole admin was
      // deactivated correctly reads as "no admin" and gets flagged.
      this.prisma.user.findMany({
        where: { ...baseWhere, role: UserRole.ADMIN, isActive: true },
        select: { adminDepartments: { select: { departmentId: true } } },
      }),
    ]);

    const adminDeptCoverage = [
      ...new Set(adminDeptRows.flatMap((u) => u.adminDepartments.map((ad) => ad.departmentId))),
    ];

    // Swap the ciphertext for a state string. Two jobs: the response never
    // carries credential material, and the page can tell the three cases apart
    // — we have the password, the user changed it themselves so we don't, or it
    // predates this feature and was never recorded. Without the last two being
    // distinct, both are just "no password" and the page has to guess which.
    //
    // Only SUPER_ADMIN gets the fields at all; for everyone else they are
    // dropped here as well as being unreadable, so a lower-privileged caller
    // cannot even learn who has a recorded password.
    const isSuperAdmin = currentUser.role === UserRole.SUPER_ADMIN;
    const coveredBy = await this.coveringManagersOf();
    const shapedItems = items.map((u: any) => {
      const { visiblePasswordEnc, visiblePasswordSetByName, visiblePasswordSetAt, visiblePasswordSelfChangedAt, ...rest } = u;
      rest.coveringManagers = coveredBy(u);
      if (!isSuperAdmin) return rest;
      return {
        ...rest,
        passwordVisibility: visiblePasswordEnc
          ? 'available'
          : visiblePasswordSelfChangedAt
            ? 'self-changed'
            : 'not-recorded',
        passwordSetByName: visiblePasswordSetByName ?? null,
        passwordSetAt: visiblePasswordSetAt ?? null,
        passwordSelfChangedAt: visiblePasswordSelfChangedAt ?? null,
      };
    });

    return {
      items: shapedItems,
      total,
      counts: { all: allCount, ADMIN: adminCount, MANAGER: managerCount, USER: userCount, SPECIAL: specialCount },
      adminDeptCoverage,
    };
  }

  /**
   * Who manages each listed person, for the Manager column: anyone they are
   * assigned to, then every manager at or above their department — the same
   * two ways managerCoversUser counts. Without the second, a department run by
   * two managers read "Unassigned" on every row while both could approve.
   * One query for all managers + one tree load per page, not per row.
   */
  private async coveringManagersOf() {
    const [managers, tree] = await Promise.all([
      this.prisma.user.findMany({
        where: { role: UserRole.MANAGER, isActive: true, deletedAt: null },
        select: { id: true, name: true, departmentId: true },
        orderBy: { name: 'asc' },
      }),
      loadDepartmentTree(this.prisma),
    ]);
    const byDept = new Map<string, { id: string; name: string }[]>();
    for (const m of managers) {
      if (!m.departmentId) continue;
      for (const d of expandWithDescendants([m.departmentId], tree)) {
        byDept.set(d, [...(byDept.get(d) ?? []), { id: m.id, name: m.name }]);
      }
    }
    const nameOf = new Map(managers.map((m) => [m.id, m.name]));
    return (u: { id: string; role: UserRole; departmentId: string | null; managers?: { managerId: string }[] }) => {
      if (!REPORTING_ROLES.includes(u.role)) return [];
      const assigned = (u.managers ?? [])
        .filter((l) => nameOf.has(l.managerId))
        .map((l) => ({ id: l.managerId, name: nameOf.get(l.managerId)! }));
      const seen = new Set(assigned.map((a) => a.id));
      const viaDept = (u.departmentId ? byDept.get(u.departmentId) ?? [] : [])
        .filter((m) => m.id !== u.id && !seen.has(m.id));
      return [...assigned, ...viaDept];
    };
  }

  /**
   * Decrypt and return one user's password for the Super Admin users page.
   *
   * Deliberately one user per call rather than a field on the list: the list is
   * fetched on every page change, search keystroke and tab switch, so putting
   * plaintext in it would spray credentials through the network log and any
   * error reporting. This is the only code path in the app that decrypts one,
   * and every call is written to the audit trail — if a password is read, there
   * is a record of who read it and when.
   *
   * Returns a reason rather than throwing when there is nothing to show, so the
   * page can explain itself instead of surfacing a generic error.
   */
  async getVisiblePassword(currentUser: AuthenticatedUser, userId: string) {
    // Narrower than who can *set* a password (ADMIN and MANAGER both create
    // users). Setting one you chose yourself tells you nothing new; reading one
    // back can surface a credential somebody else issued, so it stays tight:
    //
    //   SUPER_ADMIN — any account.
    //   FINANCE     — Associate Finance accounts only (checked below, once the
    //                 target's role is known). Finance creates those logins and
    //                 issues their passwords, so it is reading back its own.
    //
    // Anyone else is refused outright.
    const isSuperAdmin = currentUser.role === UserRole.SUPER_ADMIN;
    const isFinance = currentUser.role === UserRole.FINANCE;
    if (!isSuperAdmin && !isFinance) {
      throw new ForbiddenException('You are not allowed to view stored passwords.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        role: true,
        visiblePasswordEnc: true,
        visiblePasswordIv: true,
        visiblePasswordAuthTag: true,
        visiblePasswordSelfChangedAt: true,
      },
    });
    if (!user) throw new NotFoundException('User not found');

    if (isFinance && user.role !== UserRole.ASSOCIATE_FINANCE) {
      throw new ForbiddenException('Finance can only view Associate Finance passwords.');
    }

    if (!user.visiblePasswordEnc || !user.visiblePasswordIv || !user.visiblePasswordAuthTag) {
      return {
        available: false as const,
        reason: user.visiblePasswordSelfChangedAt
          ? 'This person set their own password through the forgot-password link, so it is not stored anywhere in readable form.'
          : 'No readable password on record — it was set before passwords started being kept this way. Set a new one and it will show here.',
      };
    }

    let password: string;
    try {
      password = this.crypto.decrypt(user.visiblePasswordEnc, user.visiblePasswordIv, user.visiblePasswordAuthTag);
    } catch {
      // Same failure mode the credentials vault handles: VAULT_SECRET_KEY was
      // rotated without re-encrypting existing rows. Report it plainly instead
      // of a 500 — the fix is to set the password again under the current key.
      return {
        available: false as const,
        reason: 'This password cannot be decrypted (the encryption key has changed since it was saved). Set a new one to fix it.',
      };
    }

    // Log the read BEFORE returning, so a reveal cannot succeed unrecorded.
    await this.approvalHistory.logAction(
      this.prisma,
      'USER',
      userId,
      'PASSWORD_VIEWED',
      currentUser.id,
      `${currentUser.name} viewed ${user.name}'s stored password.`,
    );

    return { available: true as const, password };
  }

  /**
   * The Associate Finance roster, for the page Finance manages them from.
   *
   * A dedicated endpoint rather than opening the general users list to FINANCE.
   * The `where` clause pins the role, so there is no combination of query
   * parameters that returns anything but an Associate Finance row — the scoping
   * is structural, not a filter someone could talk their way past. Widening
   * /users/paginated instead would have meant trusting a role check in a method
   * with a dozen branches.
   *
   * Includes password state because Finance is the one issuing these
   * credentials; the reveal itself is still a separate, audited call.
   */
  async listAssociateFinance() {
    const rows = await this.prisma.user.findMany({
      // FINANCE rows ride along so the page that hands out the role can take it
      // back. Without them a promoted associate simply vanished from the only
      // screen Finance has, and the undo lived with a Super Admin.
      //
      // This does NOT widen what the page can do to them: updateAssociateFinance
      // still refuses any target that is not an ASSOCIATE_FINANCE, so rename,
      // reset-password and deactivate remain associate-only. The one action a
      // FINANCE row offers is demotion, which goes through /demote and its own
      // guards.
      where: { role: { in: [UserRole.ASSOCIATE_FINANCE, UserRole.FINANCE] } },
      orderBy: [{ isActive: 'desc' }, { role: 'asc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        isActive: true,
        deactivatedAt: true,
        isOnline: true,
        lastSeen: true,
        createdAt: true,
        // Drives the undo affordance on the Associate Finance screen. The
        // SERVER is the authority (see demoteUser); these only stop the page
        // offering a button that is going to 403.
        financePromotedAt: true,
        financePromotedById: true,
        visiblePasswordEnc: true,
        visiblePasswordSetByName: true,
        visiblePasswordSetAt: true,
        visiblePasswordSelfChangedAt: true,
        // How much of the payment queue currently sits with this person. The
        // page needs it to warn before deactivating someone mid-queue, which
        // would otherwise strand those payments with nobody able to act.
        _count: { select: { indentPaymentsAssigned: true } },
      },
    });

    // Same ciphertext-to-state swap the users list does — the roster must not
    // carry credential material either.
    return rows.map(({ visiblePasswordEnc, visiblePasswordSetByName, visiblePasswordSetAt, visiblePasswordSelfChangedAt, _count, ...rest }) => ({
      ...rest,
      assignedPaymentCount: _count.indentPaymentsAssigned,
      passwordVisibility: visiblePasswordEnc
        ? 'available'
        : visiblePasswordSelfChangedAt
          ? 'self-changed'
          : 'not-recorded',
      passwordSetByName: visiblePasswordSetByName ?? null,
      passwordSetAt: visiblePasswordSetAt ?? null,
    }));
  }

  /**
   * Hand any payments this person is holding back to the unassigned pool.
   *
   * Called whenever an account is retired. A payment assigned to a login that
   * can no longer sign in is stuck: the assignee can't act on it, and the
   * queue's own rule — only Finance or the named assignee may pay — means
   * nobody else can either, until someone notices and reassigns by hand. So
   * deactivation releases them; they return to the pool and Finance can pay
   * them directly or send them to somebody else.
   *
   * Reactivation deliberately does NOT put them back. Once released they may
   * have been paid or reassigned, and silently re-taking them would undo a
   * decision somebody made in between. Sending them again is one click.
   *
   * Returns how many were released so the caller can say so plainly.
   */
  private async releasePaymentsHeldBy(prisma: any, userId: string): Promise<number> {
    const { count } = await prisma.indent.updateMany({
      where: { paymentAssigneeId: userId },
      data: { paymentAssigneeId: null, paymentAssignedById: null, paymentAssignedAt: null },
    });
    return count;
  }

  /**
   * Edit one Associate Finance account: rename, change the login email, issue a
   * new password, retire it or bring it back.
   *
   * Separate from updateUser() on purpose. That method carries the promote /
   * demote / department / admin-rights machinery, and bolting a "but only if
   * they're an Associate Finance" condition onto each of its branches is the
   * kind of check that is one refactor away from being wrong. Here the target's
   * role is verified once, up front, and the writable fields are a short
   * explicit list.
   */
  async updateAssociateFinance(
    currentUser: AuthenticatedUser,
    userId: string,
    body: { name?: string; email?: string; password?: string; isActive?: boolean },
  ) {
    const target = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, role: true, isActive: true },
    });
    if (!target) throw new NotFoundException('User not found');
    // The one check everything else rests on.
    if (target.role !== UserRole.ASSOCIATE_FINANCE) {
      throw new ForbiddenException('This page only manages Associate Finance accounts.');
    }

    const data: any = {};
    const changes: string[] = [];

    if (body.name !== undefined) {
      data.name = validateUserName(body.name);
      if (data.name !== target.name) changes.push(`name → ${data.name}`);
    }

    if (body.email !== undefined && body.email !== target.email) {
      // Partial unique index excludes soft-deleted rows, so findFirst is the
      // correct accessor here — same as create().
      const clash = await this.prisma.user.findFirst({ where: { email: body.email, id: { not: userId } } });
      if (clash) throw new ConflictException(`A user with email "${body.email}" already exists.`);
      data.email = body.email;
      changes.push(`email → ${body.email}`);
    }

    // Hash outside the transaction — bcrypt at BCRYPT_ROUNDS is ~100ms and must
    // not be held across an open tx (same reasoning as updateUser).
    if (body.password) {
      data.password = await bcrypt.hash(body.password, BCRYPT_ROUNDS);
      Object.assign(data, this.visiblePasswordFields(body.password, currentUser.name));
      // A password change ends every live session and clears any lockout — the
      // reset may be *because* the account is compromised.
      data.sessionsValidFrom = new Date();
      data.failedLoginAttempts = 0;
      data.lockedUntil = null;
      data.lastFailedLoginAt = null;
    }

    if (body.isActive !== undefined && body.isActive !== target.isActive) {
      data.isActive = body.isActive;
      data.deactivatedAt = body.isActive ? null : new Date();
      if (!body.isActive) {
        // Kick them out immediately rather than letting a live token run to
        // expiry — "deactivated" has to mean deactivated now.
        data.sessionsValidFrom = new Date();
      }
      changes.push(body.isActive ? 'reactivated' : 'deactivated');
    }

    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Nothing to change.');
    }

    let releasedPayments = 0;
    const updated = await this.prisma.$transaction(async (prisma) => {
      const row = await prisma.user.update({ where: { id: userId }, data });

      // Retiring the account releases whatever it was holding, in the same
      // transaction as the flag itself — so there is no instant where the login
      // is dead but the payments are still pinned to it.
      if (data.isActive === false) {
        releasedPayments = await this.releasePaymentsHeldBy(prisma, userId);
        if (releasedPayments > 0) {
          changes.push(`${releasedPayments} assigned payment${releasedPayments === 1 ? '' : 's'} returned to the unassigned pool`);
        }
      }

      if (changes.length) {
        await this.approvalHistory.logAction(
          prisma, 'USER', userId, 'USER_UPDATED', currentUser.id,
          `${currentUser.name} updated ${target.name} — ${changes.join('; ')}.`,
        );
      }
      // The password reset is its own trail entry — never the password, only
      // the fact — matching what updateUser() records.
      if (data.password) {
        await this.approvalHistory.logAction(
          prisma, 'USER', userId, 'PASSWORD_RESET', currentUser.id,
          `${currentUser.name} reset ${target.name}'s password — all existing sessions were invalidated.`,
        );
      }
      return row;
    });
    if (data.sessionsValidFrom) this.gateway.disconnectUser(userId);
    // Same follow-through as deactivateUser/reactivateUser: this path flips
    // the flag too, and skipped both, so nobody was offered their open work.
    if (data.isActive === false) {
      await this.notifyUserLifecycle(userId, {
        title: `Account deactivated — ${target.name}`,
        message: `${currentUser.name} deactivated ${target.name} (${target.role}). Reassign anything still on them.`,
        excludeActorId: currentUser.id,
        includeManagers: true,
        includeSuperAdmins: true,
      });
      await this.takeovers.offerOnDeactivation(userId);
    } else if (data.isActive === true) {
      await this.takeovers.withdrawOffers(userId);
    }

    await this.notifications.createNotification({
      userId,
      type: data.password ? NotificationType.WARNING : NotificationType.INFO,
      title: data.password ? 'Your password was changed' : 'Your account was updated',
      message: data.password
        ? `${currentUser.name} set a new password for your account. Ask them for it if you don't have it — you have been signed out everywhere.`
        : `${currentUser.name} updated your account (${changes.join('; ')}).`,
    }).catch(() => undefined); // never fail the edit because a notification didn't send
    // And the admin responsible for Finance, as for any password set by someone else.
    if (data.password) await this.notifyPasswordSetByOther({ ...target, departmentId: null }, currentUser);

    // `releasedPayments` rides along so the page can tell Finance exactly what
    // moved rather than leaving them to re-check the queue.
    return { ...stripUserSecrets(updated), releasedPayments };
  }

  /**
   * Retrieves a safe directory of all users specifically for frontend assignment dropdowns.
   */
  async getDirectory() {
    return this.prisma.user.findMany({
      // The master source for every assignment dropdown, so deactivated users
      // are excluded — you can't form a NEW connection to a retired account.
      where: { isActive: true },
      select: {
        id: true, name: true, email: true, role: true, departmentId: true,
        // Dropdowns read at most `.department.name`; parentId/timestamps dropped.
        department: { select: { id: true, name: true } },
        labId: true,
        isViewOnly: true,
        lab: { select: { id: true, name: true } },
        managers: { select: { managerId: true } }
      },
    });
  }

  /**
   * Retrieves the current user's profile.
   * @param userId ID of the current user.
   */
  /**
   * The managers a person should report to, validated, or `undefined` when
   * the request does not touch them. `managerIds` (the whole set) wins over
   * the single `managerId` older screens send; null / [] clears.
   */
  private async resolveManagerIds(body: any, userId: string | null, reportsToManagers: boolean): Promise<string[] | undefined> {
    const raw: string[] | undefined =
      body.managerIds !== undefined ? (body.managerIds ?? [])
      : body.managerId !== undefined ? (body.managerId ? [body.managerId] : [])
      : undefined;
    if (raw === undefined) return undefined;
    const ids = [...new Set(raw)];
    if (!ids.length) return [];
    if (!reportsToManagers) {
      throw new BadRequestException('Only users and lab logins report to a manager.');
    }
    for (const id of ids) await this.assertActiveManager(id, userId, 'be a reporting manager');
    return ids;
  }

  /** An active MANAGER who is not the person themselves. Returns the id. */
  private async assertActiveManager(managerId: string, userId: string | null, purpose: string): Promise<string> {
    if (managerId === userId) throw new BadRequestException('Nobody can be their own manager.');
    const m = await this.prisma.user.findFirst({
      where: { id: managerId, role: UserRole.MANAGER, isActive: true, deletedAt: null },
      select: { id: true },
    });
    if (!m) throw new BadRequestException(`Only an active manager can ${purpose}.`);
    return managerId;
  }

  async updateUser(currentUser: AuthenticatedUser, userId: string, body: any) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    // Role changes. Anyone but a Super Admin goes through /promote and
    // /demote: an ADMIN of dept A could once PATCH a USER to FINANCE (a global
    // role) and escalate them out of department scope — confirmed live. A
    // Super Admin may change any role in one step here; the cleanup every
    // rung would have done is applied at once (planRoleChange), with the same
    // guards promote/demote keep: not yourself, never to or from Super Admin,
    // never the last active Finance user.
    const newRole: UserRole = body.role !== undefined ? body.role : user.role;
    const roleChanging = newRole !== user.role;
    const plan = roleChanging ? planRoleChange(user.role, newRole) : null;
    if (roleChanging) {
      if (currentUser.role !== UserRole.SUPER_ADMIN) {
        throw new ForbiddenException(
          'Role changes are not allowed here — use the promote/demote workflow instead.',
        );
      }
      if (currentUser.id === userId) throw new ForbiddenException('You cannot change your own role.');
      if (user.role === UserRole.SUPER_ADMIN || newRole === UserRole.SUPER_ADMIN) {
        throw new ForbiddenException('The Super Admin role cannot be given or taken here.');
      }
      if (plan!.checkLastFinance) {
        const otherFinance = await this.prisma.user.count({
          where: { role: UserRole.FINANCE, id: { not: userId }, isActive: true, deletedAt: null },
        });
        if (otherFinance === 0) {
          throw new BadRequestException(
            `${user.name} is the only active Finance user — changing their role would leave nobody able to make payments. Make someone else Finance first.`,
          );
        }
      }
    } else if (body.reassignToManagerId) {
      throw new BadRequestException('reassignToManagerId only applies when a manager\'s role changes.');
    }

    // Where the person's department(s) land under the (possibly new) role.
    // Org-wide roles have none; USER / MANAGER need exactly one; ADMIN / LAB
    // need at least one in the department set, seeded from their department
    // if the caller sent no set.
    if (plan?.clearDepartment) body.departmentId = null;
    if (plan?.needsDepartment && !(body.departmentId ?? user.departmentId)) {
      throw new BadRequestException(`Pick a department for ${user.name} as ${ROLE_LABELS[newRole] ?? newRole}.`);
    }
    if (plan?.multiDept && !(body.adminDepartmentIds?.length)) {
      const seed = body.departmentId ?? user.departmentId;
      const current = (await this.prisma.adminDepartment.findMany({ where: { userId }, select: { departmentId: true } }))
        .map((r) => r.departmentId);
      body.adminDepartmentIds = current.length ? current : (seed ? [seed] : []);
      if (!body.adminDepartmentIds.length) {
        throw new BadRequestException(`Pick at least one department for ${user.name} as ${ROLE_LABELS[newRole] ?? newRole}.`);
      }
    }
    if (plan?.multiDept && body.departmentId === undefined && !user.departmentId) {
      body.departmentId = body.adminDepartmentIds[0];
    }

    // Who the person reports to. `managerIds` (the whole set) wins over the
    // older single `managerId`. Only users and lab logins report to anyone.
    const managerIds = await this.resolveManagerIds(body, userId, REPORTING_ROLES.includes(newRole));
    const reassignTo = plan?.handOverReports && body.reassignToManagerId
      ? await this.assertActiveManager(body.reassignToManagerId, userId, 'take over the team')
      : null;

    // Email format validation. Was previously unchecked — PATCH with
    // `email: "not-an-email"` succeeded and broke login-by-email until
    // someone fixed the row directly. Match the SAME shape class-validator's
    // @IsEmail() uses by default (the create DTO does this; the update path
    // didn't because the body is `any`).
    if (body.email !== undefined) {
      const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      const trimmed = String(body.email).trim();
      if (!EMAIL_RE.test(trimmed)) {
        throw new BadRequestException('email must be a valid email address.');
      }
      body.email = trimmed;
    }

    if (body.name !== undefined) {
      body.name = validateUserName(body.name);
    }

    // Self-permission-escalation guard: no one (not even SUPER_ADMIN) can change
    // their own role or adminDepartmentIds through this endpoint. Permission changes
    // for yourself must come from a different admin, so there's always a second pair
    // of eyes on a privilege change.
    const isSelf = currentUser.id === userId;
    if (isSelf) {
      if (body.adminDepartmentIds !== undefined) {
        throw new ForbiddenException('You cannot change your own admin-department assignments.');
      }
    }

    if (currentUser.role === UserRole.ADMIN) {
      if (user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN) {
         throw new ForbiddenException('Admins cannot edit Super Admins or other Admins.');
      }
      // The same people an admin may create: managers and users. A LAB login
      // in the admin's department slipped through — and setting its password
      // and emptying its served departments made it an organisation-wide read
      // account, since a lab with no departments sees every department.
      if (user.role !== UserRole.MANAGER && user.role !== UserRole.USER) {
         throw new ForbiddenException('Admins can edit managers and users only — ask a Super Admin.');
      }

      const allowedDepts = getAdminDepartmentIds(currentUser) ?? [];
      // Fail CLOSED on a target with no department. The check used to be
      // guarded by `user.departmentId &&`, so every org-wide account —
      // FINANCE, PROCUREMENT, INVENTORY, ASSOCIATE_FINANCE, all of which carry
      // departmentId = NULL — fell straight through it. A department-scoped
      // ADMIN could therefore edit them, including resetting their password,
      // which this endpoint also does. An ADMIN's remit is their own
      // departments, so a user who belongs to none of them is out of scope by
      // definition rather than by omission.
      if (!user.departmentId || !allowedDepts.includes(user.departmentId)) {
         throw new ForbiddenException(
           user.departmentId
             ? 'Cannot edit users outside your department.'
             : 'Cannot edit organisation-wide accounts (Finance, Procurement, Inventory, Associate Finance) — ask a Super Admin.',
         );
      }
      if (body.departmentId && !allowedDepts.includes(body.departmentId)) {
         throw new ForbiddenException('Cannot assign a department outside of your scope.');
      }
    } else if (currentUser.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('You do not have permission to edit users.');
    }

    // Friendly pre-check for email collisions on rename.
    if (body.email && body.email !== user.email) {
      const clash = await this.prisma.user.findFirst({ where: { email: body.email } });
      if (clash && clash.id !== userId) {
        throw new ConflictException(`A user with email "${body.email}" already exists.`);
      }
    }

    // Hash a supplied password BEFORE opening the transaction — bcrypt at
    // BCRYPT_ROUNDS takes ~100ms+ and must not be run while holding a tx open.
    // Previously `password` was accepted by the DTO and then silently dropped
    // from the update allow-list below: the PATCH returned 200, the old
    // password kept working, and an admin "resetting" someone's credentials
    // got a success response for a no-op (confirmed live).
    const hashedPassword =
      body.password !== undefined && body.password !== null && body.password !== ''
        ? await bcrypt.hash(String(body.password), BCRYPT_ROUNDS)
        : undefined;

    // Snapshot the prior values for audit purposes.
    const priorAdminDepts = (await this.prisma.adminDepartment.findMany({
      where: { userId },
      select: { departmentId: true },
    })).map(ad => ad.departmentId).sort();

    try {
      const updated = await this.prisma.$transaction(async (prisma) => {
      // Update basic fields. Role is intentionally NOT in this allow-list
      // — see the early-return block above for the reasoning.
      const updateData: any = {};
      if (roleChanging) {
        updateData.role = newRole;
        // The Finance undo window belongs to one promotion; a Super Admin
        // change closes it (same as promote / demote).
        updateData.financePromotedAt = null;
        updateData.financePromotedById = null;
        // View-only is a shared-terminal setting for the role it was given
        // with, and no screen shows it: carried into a new role, a view-only
        // person made Manager could approve nothing and nobody could see why.
        // A new role starts with it off unless the caller sets it.
        if (body.isViewOnly === undefined) updateData.isViewOnly = false;
      }
      if (body.name) updateData.name = body.name;
      if (body.email) updateData.email = body.email;
      if (body.departmentId !== undefined) updateData.departmentId = body.departmentId;
      // null clears the room; an absent key leaves it untouched.
      if (body.labId !== undefined) updateData.labId = body.labId;
      if (body.isViewOnly !== undefined) updateData.isViewOnly = body.isViewOnly;
      // An Associate Finance has to record payments, whatever was sent.
      if (newRole === UserRole.ASSOCIATE_FINANCE) updateData.isViewOnly = false;
      if (hashedPassword !== undefined) {
        updateData.password = hashedPassword;
        // Same reasoning as create(): a password the admin chose is one the
        // admin already knows, so it stays readable on the users page.
        Object.assign(updateData, this.visiblePasswordFields(String(body.password), currentUser.name));
        // Mirror auth.service.resetPassword: an admin-initiated reset is only
        // meaningful if it kicks the target out of every live session (the
        // reset may be *because* the account is compromised), and it should
        // clear any brute-force lockout that prompted the reset.
        updateData.sessionsValidFrom = new Date();
        updateData.failedLoginAttempts = 0;
        updateData.lockedUntil = null;
        updateData.lastFailedLoginAt = null;
      }

      if (roleChanging) {
        // Conditional on the role we read: two Super Admins changing the same
        // person at once must not both run their cleanup.
        const { count } = await prisma.user.updateMany({ where: { id: userId, role: user.role }, data: updateData });
        if (count === 0) {
          throw new ConflictException(`${user.name}'s role changed since you opened the form. Refresh and try again.`);
        }
      } else if (Object.keys(updateData).length > 0) {
        await prisma.user.update({ where: { id: userId }, data: updateData });
      }

      let reportsMoved = 0;
      if (plan) {
        if (plan.handOverReports) {
          const reports = await prisma.managerUser.findMany({ where: { managerId: userId }, select: { userId: true } });
          await prisma.managerUser.deleteMany({ where: { managerId: userId } });
          if (reassignTo) {
            for (const r of reports) {
              if (r.userId === reassignTo) continue;
              await prisma.managerUser.upsert({
                where: { managerId_userId: { managerId: reassignTo, userId: r.userId } },
                update: {},
                create: { managerId: reassignTo, userId: r.userId },
              });
            }
          }
          reportsMoved = reports.length;
        }
        if (plan.dropReportingLine) await prisma.managerUser.deleteMany({ where: { userId } });
        if (plan.clearAdminDepartments) await prisma.adminDepartment.deleteMany({ where: { userId } });
        if (plan.releasePayments) await this.releasePaymentsHeldBy(prisma, userId);
      }

      if (managerIds !== undefined) {
        await prisma.managerUser.deleteMany({ where: { userId } });
        if (managerIds.length) {
          await prisma.managerUser.createMany({ data: managerIds.map((managerId) => ({ userId, managerId })) });
        }
      }

      // Replace adminDepartments if provided. ADMIN uses it for admin scope;
      // LAB uses the same table to record multi-department service coverage.
      const effectiveRole = newRole;
      if (body.adminDepartmentIds && (effectiveRole === 'ADMIN' || effectiveRole === 'LAB')) {
        // No pin list sent (an API caller, or the set seeded above): keep the
        // "this department only" pins already there. Defaulting to none widened
        // a pinned admin's scope to every sub-department on any role change.
        const pinnedOnUpdate = new Set<string>(body.pinnedDepartmentIds ?? (await prisma.adminDepartment.findMany({
          where: { userId, includeSubDepartments: false }, select: { departmentId: true },
        })).map((r) => r.departmentId));
        await prisma.adminDepartment.deleteMany({ where: { userId } });
        if (body.adminDepartmentIds.length > 0) {
          await prisma.adminDepartment.createMany({
            data: body.adminDepartmentIds.map((depId: string) => ({
              userId,
              departmentId: depId,
              includeSubDepartments: !pinnedOnUpdate.has(depId),
            })),
          });
        }
      }

      // Audit any privilege-relevant change (dept, adminDepartments, email).
      // Role changes are blocked above, and a password reset gets its own
      // PASSWORD_RESET entry below. Plain `name` edits are still not audited —
      // they move no trust boundary.
      //
      // Email DOES move one, which is why it is here: it is the login identity
      // AND the address a password-reset link is sent to, so changing someone's
      // email is a route to taking their account over. It used to be lumped in
      // with "routine field edits" and left no trace.
      const changes: string[] = [];
      if (body.email !== undefined && body.email !== user.email) {
        changes.push(`email: ${user.email} → ${body.email}`);
      }
      if (body.departmentId !== undefined && body.departmentId !== user.departmentId) {
        changes.push(`departmentId: ${user.departmentId ?? 'null'} → ${body.departmentId ?? 'null'}`);
      }
      if (body.adminDepartmentIds) {
        const newSorted = [...body.adminDepartmentIds].sort();
        if (JSON.stringify(newSorted) !== JSON.stringify(priorAdminDepts)) {
          changes.push(`adminDepartments: [${priorAdminDepts.join(',')}] → [${newSorted.join(',')}]`);
        }
      }
      if (roleChanging) {
        const handover = !plan!.handOverReports || reportsMoved === 0 ? ''
          : reassignTo ? ` — ${reportsMoved} report(s) moved to another manager`
          : ` — ${reportsMoved} report(s) left unassigned`;
        await this.approvalHistory.logAction(
          prisma, 'USER', userId, 'ROLE_CHANGED', currentUser.id,
          `${currentUser.name} changed ${user.name}'s role from ${user.role} to ${newRole}${handover}`,
        );
        // Same reason promote/demote say so: a role change rearranges what
        // the person sees and is expected to action.
        await this.notifications.createNotification({
          userId,
          type: 'INFO',
          title: `Your role changed to ${ROLE_LABELS[newRole] ?? newRole}`,
          message: `${currentUser.name} changed it from ${ROLE_LABELS[user.role] ?? user.role}. Your sections may look different — sign out and back in if anything looks stale.`,
          relatedEntityId: userId,
          relatedEntityType: 'USER',
        }, prisma);
      }
      if (changes.length > 0) {
        await this.approvalHistory.logAction(
          prisma,
          'USER',
          userId,
          'PERMISSIONS_UPDATED',
          currentUser.id,
          `${currentUser.name} changed ${user.name}'s permissions — ${changes.join('; ')}`,
        );
      }

      // An admin resetting someone else's credentials is a security event and
      // gets its own trail entry (never the password itself — only the fact).
      if (hashedPassword !== undefined) {
        await this.approvalHistory.logAction(
          prisma,
          'USER',
          userId,
          'PASSWORD_RESET',
          currentUser.id,
          `${currentUser.name} reset ${user.name}'s password — all existing sessions were invalidated.`,
        );
      }

      return prisma.user.findUnique({
        where: { id: userId },
        include: {
          department: true,
          adminDepartments: { include: { department: true } },
        },
      });
      });
      if (hashedPassword !== undefined) this.gateway.disconnectUser(userId);
      // Someone else set this person's password: tell the admin responsible
      // for their department (an OTP to the person is planned for the next
      // version). After the commit, best-effort — never fails the change.
      if (hashedPassword !== undefined && currentUser.id !== userId) {
        // The department after this save, not before: moved and given a
        // password in one go, it is the new department's admin who is told.
        await this.notifyPasswordSetByOther({ ...user, role: newRole, departmentId: (updated as any)?.departmentId ?? null }, currentUser);
      }
      // Strip the bcrypt hash before returning — the raw findUnique above
      // includes it. Earlier version leaked the hash on every PATCH
      // response (confirmed live), giving offline-bruteforce material to
      // anyone with admin-edit access. findMe() already strips it; this
      // path missed.
      return stripUserSecrets(updated as any);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = Array.isArray(err.meta?.target) ? err.meta!.target.join(', ') : String(err.meta?.target || 'field');
        throw new ConflictException(`A user with that ${target} already exists.`);
      }
      throw err;
    }
  }

  async findMe(userId: string) {
    // Same projection as the login response, from the same list, so "who am I"
    // answers identically whether it arrives with the token or on a later
    // refresh. Previously both returned the whole row — see AUTH_USER_SELECT
    // for what that published and why it stopped.
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: AUTH_USER_SELECT,
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  /**
   * Promote a user up the role ladder: USER → MANAGER or MANAGER → ADMIN.
   *
   * Why a dedicated endpoint instead of letting people change `role` through
   * the generic update flow:
   *   1. Each promotion has *transitive* state to clean up. A USER becoming
   *      MANAGER stops reporting to their old manager (otherwise they'd
   *      still show up in someone else's "my team" view). A MANAGER becoming
   *      ADMIN needs their existing department seeded into adminDepartments,
   *      otherwise the new admin has the ADMIN role but zero scope.
   *   2. It's a privilege escalation — gating it behind its own intent-clear
   *      endpoint keeps auditing easy ("PROMOTED" vs the generic
   *      "PERMISSIONS_UPDATED") and prevents an accidental inline-edit
   *      promotion.
   *   3. Race safety: conditional updateMany guards against a concurrent
   *      promotion of the same user by another admin — without it, both
   *      transactions would commit and the cleanup steps would double-run.
   *
   * Authority matrix:
   *   USER  → MANAGER : SUPER_ADMIN or ADMIN
   *   MANAGER → ADMIN : SUPER_ADMIN only (admins can't elevate peers)
   *   No skipping ranks (USER → ADMIN in one step). Demotion is a separate
   *   workflow (deliberately) — out of scope here.
   */
  async promoteUser(currentUser: AuthenticatedUser, userId: string, targetRole: UserRole) {
    if (currentUser.id === userId) {
      throw new ForbiddenException('You cannot promote yourself.');
    }

    if (
      targetRole !== UserRole.MANAGER &&
      targetRole !== UserRole.ADMIN &&
      targetRole !== UserRole.FINANCE
    ) {
      throw new BadRequestException(
        `Promotion target must be MANAGER, ADMIN or FINANCE (got ${targetRole}).`
      );
    }

    const target = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!target) throw new NotFoundException('User not found');

    // Source-role guard: enforce the rank ladder. Skipping ranks here would
    // bypass the matching transitive cleanup (e.g. USER → ADMIN would never
    // run the MANAGER-step ManagerUser cleanup), so we reject it outright.
    //
    // FINANCE is a separate ladder, not a rung above ADMIN: the only route to it
    // is from ASSOCIATE_FINANCE, the role Finance itself can mint. Finance is
    // NOT single-holder — promoting one does not touch the existing Finance
    // user, who stays exactly as they are.
    const expectedSourceRole: UserRole =
      targetRole === UserRole.FINANCE ? UserRole.ASSOCIATE_FINANCE
      : targetRole === UserRole.MANAGER ? UserRole.USER
      : UserRole.MANAGER;
    if (target.role !== expectedSourceRole) {
      throw new BadRequestException(
        `Cannot promote ${target.name} to ${targetRole}: current role is ${target.role}, expected ${expectedSourceRole}.`
      );
    }

    // Caller authority. ADMINs can promote within their dept; only SUPER_ADMIN
    // can elevate to ADMIN. SUPER_ADMIN can do anything.
    if (targetRole === UserRole.ADMIN) {
      if (currentUser.role !== UserRole.SUPER_ADMIN) {
        throw new ForbiddenException('Only Super Admins can promote a manager to admin.');
      }
    } else if (targetRole === UserRole.FINANCE) {
      // Finance or Super Admin.
      //
      // This step hands over unrestricted control of payments: a Finance user
      // sees and can pay the WHOLE queue, where an Associate only ever sees
      // what was delegated to them. It was Super-Admin-only for exactly that
      // reason — and the boundary is genuinely self-serve now, because Finance
      // also CREATES associate logins, so a Finance user can mint a new
      // full-Finance peer end to end without anyone else involved.
      //
      // Opened up deliberately: Finance owns the money chain and is who
      // actually knows when an associate should be handed the whole queue,
      // and routing that through a Super Admin made the Associate Finance
      // screen unable to finish the workflow it starts. Demotion is NOT
      // widened to match — see demoteUser.
      if (currentUser.role !== UserRole.SUPER_ADMIN && currentUser.role !== UserRole.FINANCE) {
        throw new ForbiddenException('Only Finance or a Super Admin can promote an Associate Finance to Finance.');
      }
    } else {
      // USER → MANAGER
      if (currentUser.role === UserRole.ADMIN) {
        // ADMIN can only promote inside their administered departments.
        const allowedDepts = getAdminDepartmentIds(currentUser) ?? [];
        if (!target.departmentId || !allowedDepts.includes(target.departmentId)) {
          throw new ForbiddenException(
            'You can only promote users in your administered departments.'
          );
        }
      } else if (currentUser.role !== UserRole.SUPER_ADMIN) {
        throw new ForbiddenException('You do not have permission to promote users.');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      // Conditional update: only flip the role if the row is still in the
      // expected source state. If a concurrent admin already promoted them
      // (or deleted them), count=0 and we bail before running the transitive
      // cleanup — otherwise we'd double-seed adminDepartments or strip a
      // ManagerUser row that's no longer relevant.
      const result = await tx.user.updateMany({
        where: { id: userId, role: expectedSourceRole },
        data: {
          role: targetRole,
          // Provenance for the undo window (see demoteUser). Recorded only for
          // FINANCE: it is the one promotion a non-Super-Admin can make, so it
          // is the one that must be reversible by its author and nobody else.
          // Other promotions clear it, so a stale stamp cannot be inherited.
          ...(targetRole === UserRole.FINANCE
            ? { financePromotedAt: new Date(), financePromotedById: currentUser.id }
            : { financePromotedAt: null, financePromotedById: null }),
        },
      });
      if (result.count === 0) {
        throw new ConflictException(
          `Could not promote ${target.name} — their role changed since you loaded the page. Refresh and try again.`
        );
      }

      if (targetRole === UserRole.FINANCE) {
        // Nothing transitive to clean. An ASSOCIATE_FINANCE has no department,
        // administers none and reports to no one (users.service.ts blanks all of
        // that at creation), so the role flip is the whole change.
        //
        // Payments already delegated to them are deliberately LEFT assigned:
        // that work is still theirs to finish, and as Finance they now see the
        // full queue anyway. Clearing them would quietly drop a work list.
      } else if (targetRole === UserRole.MANAGER) {
        // The promoted user no longer reports to anyone — strip rows where
        // they're the `userId`. Their previous manager will simply lose them
        // from their team view, which matches the new reality. Their direct
        // reports (rows where they're `managerId`) stay untouched, since
        // those don't exist yet for a freshly-promoted USER anyway.
        await tx.managerUser.deleteMany({ where: { userId } });
      } else {
        // MANAGER → ADMIN. Seed an AdminDepartment row with their existing
        // department so the new admin has *some* scope on day one. Without
        // this, getAdminDepartmentIds() returns [] and they can't see or do
        // anything dept-scoped — looks like a bug to the user.
        // Their existing direct reports (ManagerUser rows where they're the
        // managerId) are intentionally preserved — those people still report
        // to them personally; the new admin scope is additive, not a replacement.
        if (target.departmentId) {
          await tx.adminDepartment.upsert({
            where: {
              userId_departmentId: { userId, departmentId: target.departmentId },
            },
            update: {},
            create: { userId, departmentId: target.departmentId },
          });
        }
      }

      await this.approvalHistory.logAction(
        tx,
        'USER',
        userId,
        'PROMOTED',
        currentUser.id,
        `${currentUser.name} promoted ${target.name} from ${expectedSourceRole} to ${targetRole}`,
      );

      // Tell the person. A role change silently rearranges their whole nav and
      // what they're expected to action — being promoted into an approval queue
      // without being told means the queue just doesn't get worked.
      await this.notifications.createNotification(
        {
          userId,
          type: 'INFO',
          title: `You're now ${ROLE_LABELS[targetRole] ?? targetRole}`,
          message: `${currentUser.name} promoted you from ${ROLE_LABELS[expectedSourceRole] ?? expectedSourceRole}. New sections may appear — sign out and back in if anything looks stale.`,
          relatedEntityId: userId,
          relatedEntityType: 'USER',
        },
        tx,
      );

      const fresh = await tx.user.findUnique({
        where: { id: userId },
        include: {
          department: true,
          adminDepartments: { include: { department: true } },
        },
      });
      if (!fresh) throw new NotFoundException('User vanished mid-promotion'); // unreachable
      return stripUserSecrets(fresh);
    });
  }

  /**
   * Demote a user one rung down the ladder — the symmetric counterpart to
   * `promoteUser`. Accidents happen (a SUPER_ADMIN promotes the wrong row),
   * and deleting + recreating the account isn't an acceptable fix because it
   * loses every audit trail tied to that user id.
   *
   * Allowed steps mirror promote in reverse:
   *   - ADMIN   → MANAGER : SUPER_ADMIN only (mirrors MANAGER→ADMIN gate).
   *                          Clears the user's AdminDepartment rows so their
   *                          admin scope evaporates with the role.
   *   - MANAGER → USER    : SUPER_ADMIN, or an ADMIN whose dept covers the
   *                          target (mirrors USER→MANAGER gate). The demoted
   *                          manager's former reports must NOT be silently
   *                          orphaned: pass `reassignToManagerId` to re-point
   *                          every report to a replacement manager. Omit it to
   *                          fall back to unassigned (now an explicit choice the
   *                          demote dialog surfaces, not a silent side-effect).
   *
   * SUPER_ADMIN cannot be demoted via this endpoint (use the admin-management
   * workflow for those). No one can demote themselves — symmetric with
   * promote and the self-edit guard, prevents locking yourself out.
   *
   * @param reassignToManagerId  Optional MANAGER to inherit the demoted
   *   manager's reports (MANAGER→USER only). Validated: must be a distinct,
   *   existing MANAGER; for ADMIN callers, inside their administered depts.
   */
  async demoteUser(
    currentUser: AuthenticatedUser,
    userId: string,
    targetRole: UserRole,
    reassignToManagerId?: string,
  ) {
    if (currentUser.id === userId) {
      throw new ForbiddenException('You cannot demote yourself.');
    }
    if (
      targetRole !== UserRole.MANAGER &&
      targetRole !== UserRole.USER &&
      targetRole !== UserRole.ASSOCIATE_FINANCE
    ) {
      throw new BadRequestException(
        `Demotion target must be MANAGER, USER or ASSOCIATE_FINANCE (got ${targetRole}).`,
      );
    }

    const target = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!target) throw new NotFoundException('User not found');

    // Source-role guard: enforce the rank ladder going down. Skipping rungs
    // would skip the matching cleanup (ADMIN→USER would leave stale
    // adminDepartments behind), so reject it.
    const expectedSourceRole: UserRole =
      targetRole === UserRole.ASSOCIATE_FINANCE ? UserRole.FINANCE
      : targetRole === UserRole.MANAGER ? UserRole.ADMIN
      : UserRole.MANAGER;
    if (target.role !== expectedSourceRole) {
      throw new BadRequestException(
        `Cannot demote ${target.name} to ${targetRole}: current role is ${target.role}, expected ${expectedSourceRole}.`
      );
    }

    // FINANCE → ASSOCIATE_FINANCE exists so a mistaken promotion can be undone.
    // Demoting the LAST Finance user cannot be undone the same way, though:
    // nobody would be left who can pay anything, and an Associate only ever
    // sees what a Finance user delegates to them — so there would be no one to
    // delegate. Refuse rather than let someone lock payments out of the system.
    if (targetRole === UserRole.ASSOCIATE_FINANCE) {
      // Finance or Super Admin — the mirror of promote. Finance can hand an
      // associate the whole queue, so it must be able to take it back; a
      // promotion it could make but not reverse would send it hunting for a
      // Super Admin to undo its own mistake.
      //
      // Two guards make this safe to delegate, and both are above/below rather
      // than here: you cannot demote YOURSELF (checked at the top of this
      // method), and you cannot demote the LAST active Finance user (checked
      // immediately below). Together they mean Finance can never strip the
      // system of everyone able to pay, nor lock itself out.
      if (currentUser.role !== UserRole.SUPER_ADMIN && currentUser.role !== UserRole.FINANCE) {
        throw new ForbiddenException('Only Finance or a Super Admin can demote a Finance user.');
      }
      // A Finance caller gets an UNDO, not a standing demotion right.
      //
      // This used to be the plain mirror of promotion, and the two guards on it
      // — not yourself, not the last active Finance — both protect AVAILABILITY
      // rather than ownership. Neither stops:
      //
      //   1. Finance creates an Associate login      (same screen)
      //   2. Finance promotes it to Finance          (allowed)
      //   3. the new Finance demotes the ORIGINAL    (not self, not the last)
      //
      // leaving the newcomer sole owner of the payment queue, with nobody above
      // Finance involved at any step. Confirmed against the running API before
      // this changed: HTTP 201.
      //
      // Null provenance means the window is CLOSED, not open: anyone promoted
      // before this existed can only be demoted by a Super Admin, which is the
      // safe direction for an unknown.
      if (currentUser.role === UserRole.FINANCE) {
        const byMe = target.financePromotedById === currentUser.id;
        const at = target.financePromotedAt ? new Date(target.financePromotedAt).getTime() : null;
        const fresh = at !== null && Date.now() - at <= UsersService.FINANCE_UNDO_WINDOW_MS;
        if (!byMe || !fresh) {
          throw new ForbiddenException(
            `You can only undo a promotion you made yourself, within ${Math.round(UsersService.FINANCE_UNDO_WINDOW_MS / 60000)} minutes of making it. Ask a Super Admin to change ${target.name}'s role.`,
          );
        }
      }
      const otherFinance = await this.prisma.user.count({
        where: { role: UserRole.FINANCE, id: { not: userId }, isActive: true, deletedAt: null },
      });
      if (otherFinance === 0) {
        throw new BadRequestException(
          `${target.name} is the only active Finance user — demoting them would leave nobody able to make payments. Promote another Associate Finance first.`,
        );
      }
    }

    // Caller authority — mirrors promote, reversed.
    //
    // The FINANCE → ASSOCIATE_FINANCE path settled its own authority in the
    // block above and must NOT fall through: the `else` here is the
    // MANAGER → USER rule, which refuses any caller that is not an admin or a
    // Super Admin, so a Finance caller was rejected with "You do not have
    // permission to demote users" AFTER having already been allowed. (Promote
    // has no equivalent hole — its branches are one if/else-if chain keyed on
    // the TARGET role, so the Finance case ends there.)
    if (targetRole === UserRole.ASSOCIATE_FINANCE) {
      // already authorised above
    } else if (target.role === UserRole.ADMIN) {
      if (currentUser.role !== UserRole.SUPER_ADMIN) {
        throw new ForbiddenException('Only Super Admins can demote an admin.');
      }
    } else {
      // MANAGER → USER
      if (currentUser.role === UserRole.ADMIN) {
        const allowedDepts = getAdminDepartmentIds(currentUser) ?? [];
        if (!target.departmentId || !allowedDepts.includes(target.departmentId)) {
          throw new ForbiddenException(
            'You can only demote managers in your administered departments.'
          );
        }
      } else if (currentUser.role !== UserRole.SUPER_ADMIN) {
        throw new ForbiddenException('You do not have permission to demote users.');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      // How the demoted manager's reports were handled — surfaced back to the
      // UI so the toast can say "3 reports moved to X" vs. "3 reports left
      // unassigned" instead of leaving the admin guessing.
      let reportsReassigned = 0;
      let reportsUnassigned = 0;
      /** Only ever non-zero on FINANCE → ASSOCIATE_FINANCE. */
      let releasedPayments = 0;

      // Conditional update — bail if the row's role shifted under us, same as promote.
      const result = await tx.user.updateMany({
        where: { id: userId, role: expectedSourceRole },
        data: {
          role: targetRole,
          // The window belongs to ONE promotion. Clearing it means a later
          // re-promotion starts a fresh window instead of inheriting the old.
          financePromotedAt: null,
          financePromotedById: null,
        },
      });
      if (result.count === 0) {
        throw new ConflictException(
          `Could not demote ${target.name} — their role changed since you loaded the page. Refresh and try again.`
        );
      }

      if (target.role === UserRole.FINANCE) {
        // FINANCE → ASSOCIATE_FINANCE. Nothing transitive in the org sense:
        // neither role has a department, administers one, or sits in a
        // reporting line. Without this branch a Finance demotion fell into the
        // MANAGER→USER case below and ran the report-reassignment path on a
        // user who has no reports.
        //
        // Assignments SURVIVE a demotion, matching promotion, which keeps them
        // on the grounds that the work "is still theirs to finish".
        //
        // They used to be released, to stop a demoted user dropping back to
        // whatever was assigned before they were ever promoted — a set nobody
        // chose and nobody remembers. The objection to that is simply that
        // nothing is lost either way: Finance sees and can pay the whole
        // queue, sees every assignment in the ASSIGNED TO column, and can
        // unassign in bulk. Releasing did not protect anything; it destroyed a
        // work list and made someone ask for it back.
        //
        // The honest residual risk is authority, not visibility: a stale
        // assignment is a live permission to pay. It is small (only indents
        // still unpaid from before the promotion) and it is visible to the one
        // role that can revoke it, which is a better trade than the asymmetry
        // it replaces — and one rule is easier to reason about than two on a
        // path that moves money.
        releasedPayments = 0;
      } else if (target.role === UserRole.ADMIN) {
        // ADMIN → MANAGER. Strip every AdminDepartment row — they no longer
        // administer anything. Their primary `departmentId` stays (they're
        // still a member of that dept as a regular MANAGER).
        await tx.adminDepartment.deleteMany({ where: { userId } });
      } else {
        // MANAGER → USER. Capture their direct reports BEFORE tearing the links
        // down, so we can re-point them to a replacement instead of orphaning.
        const reports = await tx.managerUser.findMany({
          where: { managerId: userId },
          select: { userId: true },
        });

        // Strip rows where they were the *managerId* (their team) and any row
        // where they were the *userId* (their own reporting line — usually
        // empty for a manager, cleared on the way up, but covered for safety).
        await tx.managerUser.deleteMany({ where: { OR: [{ managerId: userId }, { userId }] } });

        if (reassignToManagerId && reports.length > 0) {
          // Validate the replacement: a distinct, existing MANAGER, and — for an
          // ADMIN caller — inside their administered depts (same scope gate as
          // the demote itself) so they can't hand a team outside their remit.
          if (reassignToManagerId === userId) {
            throw new BadRequestException('Cannot reassign reports to the manager being demoted.');
          }
          const newManager = await tx.user.findUnique({ where: { id: reassignToManagerId } });
          if (!newManager || newManager.role !== UserRole.MANAGER) {
            throw new BadRequestException('Reassignment target must be an existing manager.');
          }
          if (currentUser.role === UserRole.ADMIN) {
            const allowedDepts = getAdminDepartmentIds(currentUser) ?? [];
            if (!newManager.departmentId || !allowedDepts.includes(newManager.departmentId)) {
              throw new ForbiddenException(
                'You can only reassign reports to a manager in your administered departments.'
              );
            }
          }
          // Re-point each report. Skip the new manager if they happened to be
          // one of the reports (a manager managing another manager) — that would
          // create a self-management row. upsert is idempotent for reports that
          // already reported to the new manager.
          for (const r of reports) {
            if (r.userId === reassignToManagerId) continue;
            await tx.managerUser.upsert({
              where: { managerId_userId: { managerId: reassignToManagerId, userId: r.userId } },
              update: {},
              create: { managerId: reassignToManagerId, userId: r.userId },
            });
          }
          reportsReassigned = reports.length;
        } else {
          // No replacement chosen — reports fall back to unassigned (explicit
          // choice from the dialog, no longer a silent orphaning).
          reportsUnassigned = reports.length;
        }
      }

      const reassignNote =
        reportsReassigned > 0 ? ` — ${reportsReassigned} report(s) reassigned`
        : reportsUnassigned > 0 ? ` — ${reportsUnassigned} report(s) left unassigned`
        : '';
      await this.approvalHistory.logAction(
        tx,
        'USER',
        userId,
        'DEMOTED',
        currentUser.id,
        `${currentUser.name} demoted ${target.name} from ${expectedSourceRole} to ${targetRole}${reassignNote}`,
      );

      // Counterpart to the promotion notification. Arguably MORE important:
      // a demotion REMOVES access, so sections and queues disappear from under
      // the person with no explanation unless we say something.
      await this.notifications.createNotification(
        {
          userId,
          type: 'INFO',
          title: `Your role changed to ${ROLE_LABELS[targetRole] ?? targetRole}`,
          message: `${currentUser.name} changed it from ${ROLE_LABELS[expectedSourceRole] ?? expectedSourceRole}. Some sections you had will be gone.`
            + (releasedPayments > 0
              ? ` ${releasedPayments} payment${releasedPayments === 1 ? '' : 's'} assigned to you went back to the unassigned queue — ask ${currentUser.name} to re-send any you were working on.`
              : ''),
          relatedEntityId: userId,
          relatedEntityType: 'USER',
        },
        tx,
      );

      const fresh = await tx.user.findUnique({
        where: { id: userId },
        include: {
          department: true,
          adminDepartments: { include: { department: true } },
        },
      });
      if (!fresh) throw new NotFoundException('User vanished mid-demotion'); // unreachable
      // Counts ride along so the UI toast can be specific about report fate.
      return { ...stripUserSecrets(fresh), reportsReassigned, reportsUnassigned, releasedPayments };
    });
  }

  async deleteUser(currentUser: AuthenticatedUser, userId: string) {
    if (currentUser.id === userId) {
      throw new BadRequestException('Cannot delete your own account');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (user.role === UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Cannot delete a Super Admin account');
    }

    // Log BEFORE the delete: the FK on approvalHistory.performedBy → User is
    // Restrict/SetNull depending on schema, so recording against the target
    // user's id with a snapshot of who/why preserves the audit trail even if
    // the row later gets cascade-cleaned. Outside a transaction because the
    // delete is a single statement.
    await this.approvalHistory.logAction(
      null,
      'USER',
      userId,
      'USER_DELETED',
      currentUser.id,
      `${currentUser.name} deleted user ${user.name} (${user.email}, role=${user.role})`,
    );

    await this.prisma.user.delete({ where: { id: userId } });
    this.gateway.disconnectUser(userId);
    // A deleted person's open work needs an owner just as a deactivated one's does.
    await this.takeovers.offerOnDeactivation(userId);
    return { message: `User ${user.name} deleted successfully` };
  }

  /**
   * Deactivate a user — the reversible "remove a user" action. The account is
   * retired, not deleted: it can no longer be assigned to new work and is
   * dropped from every assignment dropdown (getDirectory filters isActive), but
   * the row stays visible and every historical record + attribution is
   * preserved. Reversible via reactivateUser.
   *
   * Guards mirror deleteUser: you can't deactivate your own account or a
   * SUPER_ADMIN, and deactivating an already-deactivated user is a no-op error.
   */
  async deactivateUser(currentUser: AuthenticatedUser, userId: string) {
    if (currentUser.id === userId) {
      throw new BadRequestException('Cannot deactivate your own account');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (user.role === UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Cannot deactivate a Super Admin account');
    }
    if (user.isActive === false) {
      throw new BadRequestException(`${user.name} is already deactivated`);
    }

    // Flip the flag inline (v1's repo.setUserActive): isActive=false stamps
    // deactivatedAt so we know when the account was retired. Bumping
    // sessionsValidFrom instantly invalidates every access/refresh token the
    // user currently holds (the JWT strategy also rejects isActive=false, but
    // this makes the cut-off durable and covers the delete path identically).
    //
    // Retiring an account also hands back any payments it was holding — see
    // releasePaymentsHeldBy(). Same reasoning as the Finance-facing path: a
    // payment pinned to a login that can't sign in is stuck, because only
    // Finance or the named assignee may pay it. Both are one transaction so the
    // login is never dead while the payments are still pinned to it.
    const releasedPayments = await this.prisma.$transaction(async (prisma) => {
      await prisma.user.update({
        where: { id: userId },
        data: { isActive: false, deactivatedAt: new Date(), sessionsValidFrom: new Date() },
      });
      // Desktop alerts stop on their own: PushService sends only to active
      // users. The subscription is kept, so alerts resume when they are
      // reactivated without them having to switch alerts back on (owner, 26 Oct).
      return this.releasePaymentsHeldBy(prisma, userId);
    });
    this.gateway.disconnectUser(userId);
    await this.approvalHistory.logAction(
      null,
      'USER',
      userId,
      'USER_DEACTIVATED',
      currentUser.id,
      `${currentUser.name} deactivated user ${user.name} (${user.email}, role=${user.role})` +
        (releasedPayments > 0
          ? ` — ${releasedPayments} assigned payment${releasedPayments === 1 ? '' : 's'} returned to the unassigned pool`
          : ''),
    );

    // Deliberately NOT notifying the deactivated user — their sessions are
    // already dead and isActive=false blocks login, so a notification row for
    // them could never be read. Tell the people who have to cover the gap:
    // their manager(s), plus the other Super Admins for visibility.
    await this.notifyUserLifecycle(userId, {
      title: `Account deactivated — ${user.name}`,
      message:
        `${currentUser.name} deactivated ${user.name} (${user.role}).` +
        (releasedPayments > 0
          ? ` ${releasedPayments} payment${releasedPayments === 1 ? '' : 's'} they were assigned went back to the unassigned pool — send them to someone else or pay them directly.`
          : ' Reassign anything still on them.'),
      excludeActorId: currentUser.id,
      includeManagers: true,
      includeSuperAdmins: true,
    });

    // Their open indents, requests and BOMs: offered to who can carry them on.
    await this.takeovers.offerOnDeactivation(userId);

    return {
      message: `User ${user.name} deactivated`,
      releasedPayments,
    };
  }

  /** Restore a deactivated account: it can log in and be assigned again. */
  async reactivateUser(currentUser: AuthenticatedUser, userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (user.isActive === true) {
      throw new BadRequestException(`${user.name} is already active`);
    }

    // Reactivating clears deactivatedAt — mirrors v1's repo.setUserActive.
    await this.prisma.user.update({
      where: { id: userId },
      data: { isActive: true, deactivatedAt: null },
    });
    await this.approvalHistory.logAction(
      null,
      'USER',
      userId,
      'USER_REACTIVATED',
      currentUser.id,
      `${currentUser.name} reactivated user ${user.name} (${user.email}, role=${user.role})`,
    );

    // This one the user CAN read — their account works again.
    await this.notifications.createNotification({
      userId,
      type: 'INFO',
      title: 'Your account has been reactivated',
      message: `${currentUser.name} restored your access — you're good to go.`,
      relatedEntityId: userId,
      relatedEntityType: 'USER',
    });
    await this.notifyUserLifecycle(userId, {
      title: `Account reactivated — ${user.name}`,
      message: `${currentUser.name} reactivated ${user.name} (${user.role}). They can be assigned work again.`,
      excludeActorId: currentUser.id,
      includeManagers: true,
      includeSuperAdmins: true,
    });
    // Their work has its owner back; the "take over?" cards would lead nowhere.
    await this.takeovers.withdrawOffers(userId);

    return { message: `User ${user.name} reactivated` };
  }

  /**
   * A password was set by someone other than its owner (Super Admin → Edit,
   * an Admin, Finance for an Associate Finance). Owner's rule, 26 Oct: the
   * admin responsible for the person's department is told, so a change nobody
   * expected is noticed by someone who knows the person.
   *
   * "Responsible" = an active ADMIN of that department, or of a department
   * above it whose rights cover the ones beneath. Org-wide roles use their
   * team department (Finance / Procurement / Inventory). With no such admin —
   * Documentation has none today — the Super Admins are told instead, so the
   * notice is never dropped. The person who made the change is never told
   * about their own action.
   */
  private async notifyPasswordSetByOther(
    target: { id: string; name: string; role: string; departmentId: string | null },
    actor: AuthenticatedUser,
  ): Promise<void> {
    try {
      const homeKey = ROLE_HOME[target.role]?.key;
      const dept = target.departmentId
        ? await this.prisma.department.findUnique({ where: { id: target.departmentId }, select: { id: true, name: true } })
        : homeKey
          ? await this.prisma.department.findUnique({ where: { roleHome: homeKey }, select: { id: true, name: true } })
          : null;

      let recipients = dept ? await departmentAdminIds(this.prisma, dept.id) : [];
      recipients = recipients.filter((id) => id !== actor.id && id !== target.id);
      if (recipients.length === 0) {
        const supers = await this.prisma.user.findMany({
          where: { role: UserRole.SUPER_ADMIN, isActive: true, deletedAt: null, id: { notIn: [actor.id, target.id] } },
          select: { id: true },
        });
        recipients = supers.map((s) => s.id);
      }
      if (recipients.length === 0) return;

      const where = dept ? ` (${dept.name})` : '';
      await this.notifications.createManyNotifications(recipients.map((userId) => ({
        userId,
        type: 'WARNING' as const,
        title: `Password changed — ${target.name}`,
        message: `${actor.name} set a new password for ${target.name}${where}. They have been signed out everywhere. If this was not expected, check with ${actor.name}.`,
        relatedEntityId: target.id,
        relatedEntityType: 'USER',
      })));
    } catch (e) {
      console.error('[UsersService.notifyPasswordSetByOther] failed:', e);
    }
  }

  /**
   * Fan a user-lifecycle event (deactivated / reactivated) out to the people who
   * need to act on it: the user's manager(s), who have to cover or reassign
   * their work, and the Super Admins, who own the account list.
   *
   * Separate from notifying the user themselves — a deactivated account can
   * never read its own notifications, so those two audiences are not
   * interchangeable.
   *
   * Best-effort: an account change must not fail because a notification did.
   */
  private async notifyUserLifecycle(
    subjectUserId: string,
    opts: {
      title: string;
      message: string;
      excludeActorId?: string;
      includeManagers?: boolean;
      includeSuperAdmins?: boolean;
    },
  ): Promise<void> {
    try {
      const recipients = new Set<string>();

      if (opts.includeManagers) {
        for (const id of await managersCoveringUser(this.prisma, subjectUserId)) recipients.add(id);
      }
      if (opts.includeSuperAdmins) {
        const admins = await this.prisma.user.findMany({
          where: { role: UserRole.SUPER_ADMIN, isActive: true, deletedAt: null },
          select: { id: true },
        });
        for (const a of admins) recipients.add(a.id);
      }

      recipients.delete(subjectUserId); // never tell the subject via this lane
      if (opts.excludeActorId) recipients.delete(opts.excludeActorId);
      if (recipients.size === 0) return;

      await this.notifications.createManyNotifications(
        [...recipients].map((userId) => ({
          userId,
          type: 'WARNING' as const,
          title: opts.title,
          message: opts.message,
          relatedEntityId: subjectUserId,
          relatedEntityType: 'USER',
        })),
      );
    } catch (e) {
      // Logged, not thrown — the account change itself already succeeded.
      console.error('[UsersService.notifyUserLifecycle] fan-out failed:', e);
    }
  }

  /**
   * Put everyone in a department into one room.
   *
   * The normal case — "all of Software sits in the Software Lab" — in a
   * single action, after which an admin re-homes the exceptions one by one.
   * It therefore OVERWRITES any room those people already had: a department
   * split across rooms is expected (the documentation team sits in three),
   * so refusing on conflict would make the button useless.
   *
   * Passing labId null unassigns the department instead, which is the undo
   * for a mis-clicked assignment.
   *
   * Deactivated people are included deliberately — reactivating someone
   * shouldn't leave them the only person without a room. Soft-deleted rows
   * are excluded.
   */
  async assignLabByDepartment(departmentId: string, labId: string | null) {
    // Validate both ends up front so a stale id fails loudly instead of
    // silently matching zero rows and reporting success.
    const dept = await this.prisma.department.findUnique({
      where: { id: departmentId },
      select: { id: true, name: true },
    });
    if (!dept) throw new NotFoundException('Department not found.');

    let lab: { id: string; name: string } | null = null;
    if (labId) {
      lab = await this.prisma.assetLocation.findUnique({
        where: { id: labId },
        select: { id: true, name: true },
      });
      if (!lab) throw new NotFoundException('Lab not found.');
    }

    const res = await this.prisma.user.updateMany({
      where: { departmentId, deletedAt: null },
      data: { labId },
    });

    return { updated: res.count, department: dept.name, lab: lab?.name ?? null };
  }
}