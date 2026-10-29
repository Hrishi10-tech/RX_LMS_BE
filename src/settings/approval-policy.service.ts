import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CEO_APPROVAL_THRESHOLD, isCeoApprovalRequired, setApprovalPolicy } from '../common/config/thresholds';

/**
 * The CEO-approval policy, owned by the database rather than by a constant.
 *
 * The gate itself has to stay synchronous. `ceoApprovalRequiredFor()` is called
 * from inside indent mapping and payment checks, and turning it async would
 * ripple through every caller for a value that changes about once a year. So
 * the row is read here and pushed into the module-level cache in
 * common/config/thresholds, which those pure functions already read.
 *
 * Refreshed on boot, after every write, and on a short TTL. The TTL is what
 * makes a second backend replica correct: it has its own cache and no way to be
 * told about a write on another instance, so it catches up within the window
 * instead of holding a stale policy until restart.
 */
@Injectable()
export class ApprovalPolicyService implements OnModuleInit {
  private readonly logger = new Logger(ApprovalPolicyService.name);
  /** How long a replica may hold a policy another replica has changed. */
  private static readonly TTL_MS = 15_000;
  private lastLoadedAt = 0;

  constructor(private prisma: PrismaClient) {}

  async onModuleInit() {
    // A failure here must not stop the app booting — the constants in
    // thresholds.ts are a working default, and a policy read is not worth
    // refusing to serve traffic over.
    try {
      await this.refresh();
    } catch (e: any) {
      this.logger.warn(`Could not load the approval policy at boot, using defaults: ${e?.message || e}`);
    }
  }

  /** The row, creating it on first use so a fresh database needs no seed step. */
  private async readRow() {
    return this.prisma.appSetting.upsert({
      where: { id: 'singleton' },
      update: {},
      create: { id: 'singleton' },
      select: { ceoApprovalRequired: true, ceoApprovalThreshold: true, updatedAt: true, updatedBy: { select: { name: true } } },
    });
  }

  private async refresh() {
    const row = await this.readRow();
    setApprovalPolicy({
      ceoApprovalRequired: row.ceoApprovalRequired,
      ceoApprovalThreshold: Number(row.ceoApprovalThreshold),
    });
    this.lastLoadedAt = Date.now();
    return row;
  }

  /** Current policy. Re-reads once the TTL has expired. */
  async get() {
    if (Date.now() - this.lastLoadedAt > ApprovalPolicyService.TTL_MS) {
      try {
        await this.refresh();
      } catch (e: any) {
        // Serve the cached value rather than failing the request — a blip
        // reading one row should not take down every indent screen.
        this.logger.warn(`Approval policy refresh failed, serving cache: ${e?.message || e}`);
      }
    }
    return {
      ceoApprovalRequired: isCeoApprovalRequired(),
      ceoApprovalThreshold: CEO_APPROVAL_THRESHOLD(),
    };
  }

  async update(
    patch: { ceoApprovalRequired?: boolean; ceoApprovalThreshold?: number },
    user: { id?: string; name?: string },
  ) {
    const before = await this.get();
    const row = await this.prisma.appSetting.upsert({
      where: { id: 'singleton' },
      update: { ...patch, updatedById: user?.id ?? null },
      create: { id: 'singleton', ...patch, updatedById: user?.id ?? null },
      select: { ceoApprovalRequired: true, ceoApprovalThreshold: true, updatedAt: true, updatedBy: { select: { name: true } } },
    });
    setApprovalPolicy({
      ceoApprovalRequired: row.ceoApprovalRequired,
      ceoApprovalThreshold: Number(row.ceoApprovalThreshold),
    });
    this.lastLoadedAt = Date.now();

    // Worth a log line: this changes which indents need a second signature, and
    // "why did that indent suddenly need the CEO?" is otherwise unanswerable.
    this.logger.warn(
      `Approval policy changed by ${user?.name || user?.id || 'unknown'}: ` +
      `required ${before.ceoApprovalRequired} → ${row.ceoApprovalRequired}, ` +
      `threshold ₹${before.ceoApprovalThreshold} → ₹${Number(row.ceoApprovalThreshold)}`,
    );
    return this.describe(row);
  }

  async getDetailed() {
    const row = await this.readRow();
    return this.describe(row);
  }

  private describe(row: {
    ceoApprovalRequired: boolean;
    ceoApprovalThreshold: any;
    updatedAt: Date;
    updatedBy?: { name: string } | null;
  }) {
    return {
      ceoApprovalRequired: row.ceoApprovalRequired,
      ceoApprovalThreshold: Number(row.ceoApprovalThreshold),
      updatedAt: row.updatedAt,
      updatedByName: row.updatedBy?.name ?? null,
    };
  }
}
