import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { PrismaClient, AssetIntakeStatus, UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { buildDepartmentScope } from '../common/utils/department-scope.util';
import { NotificationsService } from '../notifications/notifications.service';
import { FixedAssetsService } from '../fixed-assets/fixed-assets.service';
import { ReceiveAssetIntakeDto } from './dto/receive-asset-intake.dto';

/**
 * The inventory → Finance handoff for capital items.
 *
 * Inventory receives a procurement indent and marks a line "For Asset" instead
 * of shelving it as consumable stock; that creates an AssetIntake (see
 * `InventoryStockService.receiveFromIndent`). Finance then registers it here,
 * which mints one FA-tagged FixedAsset per unit.
 *
 * The frontend for this shipped without any backend at all — AssetIntakeModal
 * called GET /asset-intakes, GET /asset-intakes/count and
 * POST /asset-intakes/:id/receive, none of which existed, so the button 404'd
 * and the "For Asset" toggle upstream had nowhere to route to.
 */
@Injectable()
export class AssetIntakesService {
  private readonly logger = new Logger(AssetIntakesService.name);

  /**
   * Roles that can register an intake — kept in step with the `@Roles` list on
   * every route of `AssetIntakesController`.
   */
  private static readonly REGISTERING_ROLES: UserRole[] = [
    UserRole.SUPER_ADMIN,
    UserRole.ADMIN,
    UserRole.INVENTORY,
    UserRole.FINANCE,
    UserRole.ASSOCIATE_FINANCE,
  ];

  /**
   * Separation of duties: the person who routed a line to Finance may not be
   * the person who registers it as a fixed asset.
   *
   * Without this the same inventory user could mark a delivery "For Asset" and
   * then mint the FA-tagged assets from it themselves — one person deciding
   * that goods arrived, what they were worth, and that they are now on the
   * register, with nobody checking. The trail recorded both sides
   * (`routedById` / `receivedById`) but nothing enforced that they differed.
   *
   * The rule is **self-disabling when it cannot be satisfied**. A four-eyes
   * rule needs two pairs of eyes: if this user is the only account that could
   * register an intake, enforcing it doesn't add a check, it just removes the
   * lab's only route onto the asset register. So it enforces only when at
   * least one OTHER eligible, active user exists — and it turns itself back on
   * the moment a second one does, with no configuration and nothing to
   * remember. That's better than the env flag it replaces, which had to be set
   * correctly in advance by whoever was about to get locked out.
   *
   * `ASSET_INTAKE_ALLOW_SELF_REGISTER=true` still forces it off, for a lab that
   * has several eligible accounts but genuinely wants one person doing both
   * jobs.
   */
  private async isFourEyesEnforced(currentUser: AuthenticatedUser): Promise<boolean> {
    if (String(process.env.ASSET_INTAKE_ALLOW_SELF_REGISTER).toLowerCase() === 'true') {
      return false;
    }
    const others = await this.prisma.user.count({
      where: {
        id: { not: currentUser.id },
        role: { in: AssetIntakesService.REGISTERING_ROLES },
        deletedAt: null,
        isActive: true,
      },
    });
    if (others === 0) {
      this.logger.warn(
        `Asset-intake four-eyes rule relaxed for ${currentUser.email ?? currentUser.id}: ` +
          'no other active account can register an intake, so the rule cannot be satisfied. ' +
          'It re-enables itself as soon as a second eligible user exists.',
      );
    }
    return others > 0;
  }

  constructor(
    private prisma: PrismaClient,
    private fixedAssets: FixedAssetsService,
    private notifications: NotificationsService,
  ) {}

  /**
   * Department scope for the queue. FINANCE / ASSOCIATE_FINANCE / INVENTORY are
   * org-wide here (they are central roles, and the whole point is that
   * inventory in any department routes to one finance desk); an ADMIN sees only
   * the departments they administer.
   */
  private scope(currentUser: AuthenticatedUser) {
    return buildDepartmentScope(currentUser, {
      globalRoles: [UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE, UserRole.INVENTORY],
    });
  }

  /**
   * The pending queue, oldest first — the order the goods arrived in.
   *
   * Shape is flattened to exactly what AssetIntakeModal reads
   * (`id, name, qty, unitValue, currency, indentSerialNo, routedByName`) rather
   * than returning nested relations the UI would have to dig through.
   */
  async listPending(currentUser: AuthenticatedUser) {
    const fourEyes = await this.isFourEyesEnforced(currentUser);
    const rows = await this.prisma.assetIntake.findMany({
      where: { ...this.scope(currentUser), status: AssetIntakeStatus.PENDING },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: {
        id: true,
        name: true,
        qty: true,
        unitValue: true,
        currency: true,
        indentSerialNo: true,
        createdAt: true,
        department: { select: { id: true, name: true } },
        routedBy: { select: { id: true, name: true } },
      },
    });

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      qty: r.qty,
      unitValue: r.unitValue != null ? Number(r.unitValue) : null,
      currency: r.currency,
      indentSerialNo: r.indentSerialNo,
      routedById: r.routedBy?.id ?? null,
      routedByName: r.routedBy?.name ?? null,
      // Precomputed so the modal doesn't have to know the policy or compare
      // ids itself — it just disables the row and says why.
      canRegister: !(fourEyes && r.routedBy?.id === currentUser.id),
      departmentId: r.department?.id ?? null,
      departmentName: r.department?.name ?? null,
      createdAt: r.createdAt,
    }));
  }

  /**
   * Badge count. Returns a bare integer — FixedAssetsPage reads
   * `res.data.data` and type-checks it as a number.
   */
  async pendingCount(currentUser: AuthenticatedUser): Promise<number> {
    const fourEyes = await this.isFourEyesEnforced(currentUser);
    return this.prisma.assetIntake.count({
      where: {
        ...this.scope(currentUser),
        status: AssetIntakeStatus.PENDING,
        // Exclude rows this user is barred from registering by the four-eyes
        // rule. Counting them produced a badge that could never be cleared:
        // the only inventory clerk routes a line, the badge shows 1 forever,
        // and the only way to discover why was to fill in the whole modal and
        // take a 403 at submit.
        ...(fourEyes ? { NOT: { routedById: currentUser.id } } : {}),
      },
    });
  }

  /**
   * Register a routed item into the fixed-asset register: one FA-tagged asset
   * per unit.
   *
   * Asset creation delegates to `FixedAssetsService.create`, which owns asset-tag
   * generation, per-category depreciation defaults and location resolution.
   * Duplicating any of that here would mean intake-registered assets silently
   * differing from hand-entered ones.
   */
  async receive(currentUser: AuthenticatedUser, id: string, dto: ReceiveAssetIntakeDto) {
    const intake = await this.prisma.assetIntake.findUnique({ where: { id } });
    if (!intake) throw new NotFoundException('Asset intake not found');
    if (intake.status !== AssetIntakeStatus.PENDING) {
      throw new BadRequestException('This intake has already been registered.');
    }

    const adminScope = this.scope(currentUser);
    if (adminScope.departmentId && !this.inScope(adminScope.departmentId, intake.departmentId)) {
      throw new BadRequestException('This intake belongs to a department you do not administer.');
    }

    if (intake.routedById === currentUser.id && (await this.isFourEyesEnforced(currentUser))) {
      throw new ForbiddenException(
        `You routed ${intake.indentSerialNo} to Finance, so someone else has to register it. ` +
          'Ask another Finance or Inventory user to receive this intake.',
      );
    }

    // Never mint more assets than units actually arrived. Defaults to the whole
    // delivery, which is what the modal pre-fills.
    const count = dto.count ?? intake.qty;
    if (count < 1 || count > intake.qty) {
      throw new BadRequestException(
        `This intake covers ${intake.qty} unit(s), so between 1 and ${intake.qty} assets can be registered from it.`,
      );
    }

    // Claim the row before doing any work, so two finance users clicking
    // Receive at the same moment can't both register the same delivery.
    const claim = await this.prisma.assetIntake.updateMany({
      where: { id, status: AssetIntakeStatus.PENDING },
      data: {
        status: AssetIntakeStatus.RECEIVED,
        receivedById: currentUser.id,
        receivedAt: new Date(),
      },
    });
    if (claim.count !== 1) {
      throw new ConflictException('Someone else just registered this intake — refresh the queue.');
    }

    const purchaseValue =
      dto.purchaseValue != null
        ? dto.purchaseValue
        : intake.unitValue != null
          ? Number(intake.unitValue)
          : null;

    const createdAssetIds: string[] = [];
    try {
      for (let unit = 0; unit < count; unit++) {
        const asset = await this.fixedAssets.create(currentUser, {
          name: intake.name,
          category: dto.category,
          // The department is taken from the INTAKE, not the request body: the
          // asset belongs to whoever the indent was raised for, and letting the
          // caller choose would sidestep that.
          departmentId: intake.departmentId,
          condition: dto.condition,
          assetType: dto.assetType,
          ownership: dto.ownership,
          companyId: dto.companyId ?? null,
          locationId: dto.locationId,
          location: dto.location,
          custodianId: dto.custodianId,
          purchaseValue,
          // Anchor depreciation to when the goods actually arrived, not to
          // whenever someone got round to registering the intake.
          //
          // Deliberately NOT `purchaseDate`: the schema is explicit that
          // purchaseDate is the acquisition date, "distinct from createdAt
          // (which is when the record was first entered in the system)" — and
          // `AssetIntake.createdAt` is exactly a system-entry timestamp. An
          // item invoiced in March, delivered in June and registered in July
          // would get purchaseDate = June, indistinguishable from a date
          // Finance actually entered, and it lands in the CREATED audit diff
          // as if the user supplied it. Same rule the depreciation service
          // follows: don't invent a financial fact. Finance can fill in the
          // real purchase date afterwards without disturbing this.
          depreciationStartDate: intake.createdAt.toISOString(),
          remarks: `Registered from ${intake.indentSerialNo} via inventory asset intake.`,
        });
        createdAssetIds.push(asset.id);
      }
    } catch (e: any) {
      // Put the intake back so the queue still shows it. Without this a failure
      // part-way through would leave the delivery marked registered with fewer
      // assets than units — or none at all — and no way to retry it.
      await this.prisma.assetIntake.updateMany({
        where: { id },
        data: {
          status: AssetIntakeStatus.PENDING,
          receivedById: null,
          receivedAt: null,
          createdAssetIds,
        },
      });
      this.logger.warn(
        `Asset intake ${id} rolled back after ${createdAssetIds.length}/${count} asset(s): ${e?.message || e}`,
      );
      throw new BadRequestException(
        createdAssetIds.length > 0
          ? `Registered ${createdAssetIds.length} of ${count} assets before failing (${e?.message || 'unknown error'}). ` +
            'The intake was returned to the queue; the assets already created are in the register.'
          : `Could not register this asset: ${e?.message || 'unknown error'}`,
      );
    }

    await this.prisma.assetIntake.update({
      where: { id },
      data: { createdAssetIds },
    });

    // Close the loop for whoever routed it. They handed goods across to finance
    // and otherwise get no signal that it was ever dealt with.
    if (intake.routedById && intake.routedById !== currentUser.id) {
      try {
        await this.notifications.createNotification({
          userId: intake.routedById,
          type: 'INFO',
          title: `Asset registered — ${intake.name}`,
          message:
            `${currentUser.name} registered ${createdAssetIds.length} asset(s) from ${intake.indentSerialNo} ` +
            'into the fixed-asset register.',
          relatedEntityId: intake.indentId,
          relatedEntityType: 'INDENT',
        });
      } catch (e: any) {
        // Best-effort: the assets exist and the intake is closed. A notification
        // hiccup must not fail an operation that already committed.
        this.logger.warn(`Asset-intake notification failed for ${id}: ${e?.message || e}`);
      }
    }

    return { createdCount: createdAssetIds.length, assetIds: createdAssetIds, intakeId: id };
  }

  /** Handles both the single-value and `{ in: [...] }` shapes buildDepartmentScope returns. */
  private inScope(scoped: any, departmentId: string): boolean {
    if (typeof scoped === 'string') return scoped === departmentId;
    if (Array.isArray(scoped?.in)) return scoped.in.includes(departmentId);
    return true;
  }
}
