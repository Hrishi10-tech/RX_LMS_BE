import {
    Injectable,
    NotFoundException,
    ForbiddenException,
    BadRequestException,
    ConflictException,
    Logger,
} from '@nestjs/common';
import {
    PrismaClient,
    UserRole,
    FixedAssetProposalType,
    FixedAssetApprovalStatus,
    FixedAssetEventType,
    NotificationType,
    Prisma,
} from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { getAdminDepartmentIds } from '../common/utils/department-scope.util';
import { FixedAssetsService } from './fixed-assets.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Approval-queue service for fixed-asset changes. Pulled into its own
 * service so the core CRUD file stays focused and the queue's tx-heavy
 * methods (apply-on-approve) don't crowd the read path.
 *
 * Design:
 *   - Submission is OPT-IN. Existing direct CRUD endpoints still work; the
 *     queue is for cases where a user lacks direct write rights, or wants
 *     a second-pair-of-eyes review on a sensitive change.
 *   - Approval applies the proposed change via the existing FixedAssetsService
 *     methods, so the audit log (FixedAssetEvent) + notifications fan-out
 *     happen exactly as if the change had been made directly. The approval
 *     row itself records the decision, but the asset's history shows the
 *     same CREATED/UPDATED/CUSTODIAN_TRANSFERRED events users already know.
 *   - Reviewers are ADMIN or SUPER_ADMIN. Self-approval is blocked.
 */
@Injectable()
export class FixedAssetApprovalsService {
  private readonly logger = new Logger(FixedAssetApprovalsService.name);
    constructor(
        private prisma: PrismaClient,
        private assets: FixedAssetsService,
        private notifications: NotificationsService,
    ) {}

    /**
     * Full-validation gate. Returns the first missing field name, or
     * null if the payload is complete enough to transition DRAFT→PENDING.
     *
     * "Complete" = every business-critical field the user listed:
     *   name, category, condition, department, location, custodian
     *   (id or label), assetType, company, ownership, purchaseValue,
     *   currentValue, purchaseDate, warrantyExpiresAt, nextMaintenanceDueAt,
     *   maintenanceIntervalDays.
     *
     * UPDATE proposals only require the changed fields to be non-empty
     * (you don't have to re-specify every field to push an update).
     * TRANSFER proposals just need newCustodianId + reason.
     */
    private completenessGate(
        proposalType: FixedAssetProposalType,
        changes: Record<string, any>,
    ): string | null {
        if (proposalType === FixedAssetProposalType.TRANSFER) {
            if (!changes.newCustodianId) return 'newCustodianId';
            if (!changes.reason?.toString().trim()) return 'reason';
            return null;
        }
        if (proposalType === FixedAssetProposalType.UPDATE) {
            // For UPDATE we don't enforce the full asset shape — partial
            // edits are the whole point. Just require ≥1 field.
            const keys = Object.keys(changes).filter(k => changes[k] !== undefined && changes[k] !== '');
            return keys.length === 0 ? 'any field' : null;
        }
        // CREATE — full shape required. The list itself lives on
        // FixedAssetsService so the direct-create path and this gate cannot
        // drift apart again; they were demanding different things, with the
        // REVIEWED route stricter than the unreviewed one.
        return FixedAssetsService.firstMissingCreateField(changes);
        return null;
    }

    /**
     * Submit a proposal. Anyone with read access to the asset can propose
     * a change — even users who can't write directly. CREATE proposals
     * carry no fixedAssetId; UPDATE/TRANSFER must reference an existing
     * asset within the requester's department scope.
     *
     * `status` is optional and defaults to PENDING for backward compat.
     * Passing `status: 'DRAFT'` parks the proposal in the proposer's
     * drafts list (full validation deferred); only the proposer sees
     * their drafts. Calling /submit later flips DRAFT→PENDING after
     * the full completeness gate passes.
     */
    async submitProposal(
        currentUser: AuthenticatedUser,
        body: {
            proposalType: FixedAssetProposalType;
            fixedAssetId?: string;
            proposedChanges: Record<string, any>;
            status?: FixedAssetApprovalStatus;
        },
    ) {
        if (!body.proposedChanges || typeof body.proposedChanges !== 'object') {
            throw new BadRequestException('proposedChanges must be a non-empty object.');
        }

        const requestedStatus = body.status ?? FixedAssetApprovalStatus.PENDING;
        if (
            requestedStatus !== FixedAssetApprovalStatus.DRAFT &&
            requestedStatus !== FixedAssetApprovalStatus.PENDING
        ) {
            throw new BadRequestException('Submit can only set status to DRAFT or PENDING.');
        }

        // DRAFT: minimal sanity — must have a name to identify it in the
        // proposer's drafts list; everything else can be filled in later.
        if (requestedStatus === FixedAssetApprovalStatus.DRAFT) {
            if (body.proposalType === FixedAssetProposalType.CREATE && !body.proposedChanges.name?.toString().trim()) {
                throw new BadRequestException('Draft requires at least a name so you can find it again.');
            }
            if (
                (body.proposalType === FixedAssetProposalType.UPDATE || body.proposalType === FixedAssetProposalType.TRANSFER) &&
                !body.fixedAssetId
            ) {
                throw new BadRequestException(`Draft of ${body.proposalType} requires fixedAssetId.`);
            }
        } else {
            // PENDING: full validation via the completeness gate. Catches
            // payload tampering between draft and submit too.
            // Validity, not just presence. The gate below only asks whether a
            // field was filled in — so a proposal carrying condition: "NEW"
            // (not a real value) sailed through submission and blew up when
            // FINANCE clicked Approve. The reviewer got an error about a field
            // the SUBMITTER typed, and the submitter never saw it. Run the same
            // checks the direct-create path runs, at the moment the person who
            // can fix it is still looking at the form.
            this.assets.validateProposedAssetFields(body.proposedChanges);

            const missing = this.completenessGate(body.proposalType, body.proposedChanges);
            if (missing) {
                throw new BadRequestException(
                    `Cannot submit for approval — missing required field: ${missing}. Save as draft instead, or fill it in.`
                );
            }
        }

        // Type-specific validation. Keeping it shallow here — the existing
        // FixedAssetsService methods will validate field shapes again when
        // the proposal is applied. The double-check is intentional: catching
        // garbage at submit prevents queue clutter, while the second check
        // at apply-time defends against payload tampering between submit and
        // approve.
        switch (body.proposalType) {
            case FixedAssetProposalType.CREATE:
                // For PENDING we already validated via the completeness
                // gate above. For DRAFT the only requirement is "has a name".
                if (body.fixedAssetId) {
                    throw new BadRequestException('CREATE proposal should not specify fixedAssetId.');
                }
                break;
            case FixedAssetProposalType.UPDATE:
                if (!body.fixedAssetId) throw new BadRequestException('UPDATE proposal requires fixedAssetId.');
                if (requestedStatus === FixedAssetApprovalStatus.PENDING && Object.keys(body.proposedChanges).length === 0) {
                    throw new BadRequestException('UPDATE proposal must include at least one changed field.');
                }
                break;
            case FixedAssetProposalType.TRANSFER:
                if (!body.fixedAssetId) throw new BadRequestException('TRANSFER proposal requires fixedAssetId.');
                if (requestedStatus === FixedAssetApprovalStatus.PENDING && (!body.proposedChanges.newCustodianId || !body.proposedChanges.reason)) {
                    throw new BadRequestException('TRANSFER proposal requires newCustodianId and reason.');
                }
                break;
            default:
                throw new BadRequestException(`Unknown proposalType: ${body.proposalType}`);
        }

        // Department-scope guard for ADMIN role on existing-asset proposals.
        if (body.fixedAssetId) {
            const asset = await this.prisma.fixedAsset.findUnique({ where: { id: body.fixedAssetId } });
            if (!asset) throw new NotFoundException('Asset not found');
            const adminDepts = getAdminDepartmentIds(currentUser);
            if (adminDepts && !adminDepts.includes(asset.departmentId)) {
                throw new ForbiddenException('Cannot propose changes to assets outside your departments.');
            }
        }

        const created = await this.prisma.fixedAssetApproval.create({
            data: {
                fixedAssetId: body.fixedAssetId || null,
                proposalType: body.proposalType,
                proposedChanges: body.proposedChanges as Prisma.InputJsonValue,
                status: requestedStatus,
                requestedById: currentUser.id,
            },
            include: {
                fixedAsset: { select: { id: true, assetTag: true, name: true } },
                requestedBy: { select: { id: true, name: true } },
            },
        });

        // Drafts are private to the proposer — no audit event on the asset,
        // no reviewer notification, no queue noise. The proposer can edit
        // and submit later via /:id/submit.
        if (requestedStatus === FixedAssetApprovalStatus.DRAFT) {
            return created;
        }

        // Audit on the asset side too (where applicable) — gives the asset's
        // own history a record that a proposal was raised against it.
        if (body.fixedAssetId) {
            await this.prisma.fixedAssetEvent.create({
                data: {
                    fixedAssetId: body.fixedAssetId,
                    eventType: FixedAssetEventType.APPROVAL_REQUESTED,
                    performedById: currentUser.id,
                    diff: { proposalId: created.id, proposalType: body.proposalType, changes: body.proposedChanges } as Prisma.InputJsonValue,
                },
            });
        }

        // Notify FINANCE — the only reviewer role with a FixedAssetsPage route.
        // ADMIN/SUPER_ADMIN stay authorized to approve/reject but have no review
        // page, so paging them was a dead end. Best-effort fan-out.
        try {
            const reviewers = await this.prisma.user.findMany({
                where: { role: UserRole.FINANCE, isActive: true, deletedAt: null },
                select: { id: true },
            });
            // A CREATE proposal has no asset row yet, so there is no tag to
            // quote — but the proposed NAME is right there in the payload. The
            // placeholder meant a reviewer holding several pending proposals
            // saw "Asset proposal to review — (new asset)" on every one of them
            // and had to open each to tell them apart.
            const proposedName = (body.proposedChanges?.name ?? '').toString().trim();
            const assetLabel = created.fixedAsset?.assetTag || proposedName || '(new asset)';
            await this.notifications.createManyNotifications(
                reviewers
                    .filter((r: { id: string }) => r.id !== currentUser.id) // don't ping self
                    .map((r: { id: string }) => ({
                        userId: r.id,
                        type: NotificationType.INFO,
                        title: `Asset proposal to review — ${assetLabel}`,
                        message: `${currentUser.name} submitted an asset ${String(body.proposalType).toLowerCase().replace(/_/g, ' ')} proposal for ${assetLabel}. Please review it.`,
                        relatedEntityId: created.id,
                        relatedEntityType: 'FIXED_ASSET_APPROVAL',
                    })),
            );
        } catch {
            // Notification fan-out is best-effort — the proposal is already
            // persisted, reviewers will see it on the queue page either way.
        }

        return created;
    }

    /**
     * List proposals, filterable by status. ADMIN/SUPER_ADMIN see all;
     * everyone else sees only their own submissions.
     */
    async listApprovals(
        currentUser: AuthenticatedUser,
        filters: { status?: FixedAssetApprovalStatus } = {},
    ) {
        const where: Prisma.FixedAssetApprovalWhereInput = {};
        if (filters.status) where.status = filters.status;

        // Reviewers (ADMIN / SUPER_ADMIN / FINANCE) see the full queue.
        // Submitters see only their own submissions.
        const REVIEWER_ROLES = new Set<UserRole>([UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE]);
        const isReviewer = REVIEWER_ROLES.has(currentUser.role);

        // Drafts are private to the proposer — reviewers should never
        // see them in the queue, even if they were the proposer.
        // We scope by requestedById in that case (the proposer's drafts
        // page hits this endpoint with status=DRAFT explicitly).
        if (filters.status === FixedAssetApprovalStatus.DRAFT) {
            where.requestedById = currentUser.id;
        } else if (!filters.status) {
            // No explicit filter — never leak DRAFTs to anyone but the proposer.
            where.NOT = { status: FixedAssetApprovalStatus.DRAFT };
        }

        if (!isReviewer) {
            where.requestedById = currentUser.id;
        } else if (currentUser.role === UserRole.ADMIN) {
            // ADMIN sees proposals against assets in their administered depts +
            // ALL CREATE proposals (since the asset doesn't exist yet, we can't
            // filter by dept yet — admins triage these and approve the ones
            // for their dept). FINANCE + SUPER_ADMIN see everything org-wide
            // because their lens is the finance / executive view, not the
            // departmental one.
            const adminDepts = getAdminDepartmentIds(currentUser) ?? [];
            where.OR = [
                { fixedAsset: { departmentId: { in: adminDepts } } },
                { proposalType: FixedAssetProposalType.CREATE },
            ];
        }

        return this.prisma.fixedAssetApproval.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            // `select` (not `include`): the queue UI + draft-count fetch read
            // only the fields below. Dropped as proven-unread: the `requestedById`
            // / `reviewedById` FK scalars (UI uses the relation's `.id`),
            // `updatedAt`, both user `email`s, and `fixedAsset.departmentId`
            // (server-side filter only, never rendered).
            select: {
                id: true,
                fixedAssetId: true,
                proposalType: true,
                proposedChanges: true,
                status: true,
                reviewedAt: true,
                reviewerComment: true,
                createdAt: true,
                fixedAsset: { select: { id: true, assetTag: true, name: true } },
                requestedBy: { select: { id: true, name: true } },
                reviewedBy: { select: { id: true, name: true } },
            },
            take: 200,
        });
    }

    /**
     * Integer-only count of PENDING proposals the caller may review — powers the
     * Fixed Assets sidebar badge (FINANCE is the only reviewer with that nav).
     * Mirrors listApprovals' reviewer scope: FINANCE + SUPER_ADMIN see the
     * org-wide PENDING queue; ADMIN is dept-scoped + all CREATE proposals.
     * Non-reviewers get 0 (their fixed-assets page shows no review queue).
     */
    async pendingReviewCount(currentUser: AuthenticatedUser): Promise<{ count: number }> {
        const REVIEWER_ROLES = new Set<UserRole>([UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE]);
        if (!REVIEWER_ROLES.has(currentUser.role)) return { count: 0 };

        const where: Prisma.FixedAssetApprovalWhereInput = { status: FixedAssetApprovalStatus.PENDING };
        if (currentUser.role === UserRole.ADMIN) {
            const adminDepts = getAdminDepartmentIds(currentUser) ?? [];
            where.OR = [
                { fixedAsset: { departmentId: { in: adminDepts } } },
                { proposalType: FixedAssetProposalType.CREATE },
            ];
        }
        const count = await this.prisma.fixedAssetApproval.count({ where });
        return { count };
    }

    /**
     * Reviewer department scope. FINANCE + SUPER_ADMIN review org-wide by design
     * (see REVIEWER_ROLES). An ADMIN may only approve/reject proposals targeting
     * a department they administer — resolved from the underlying asset's dept
     * (UPDATE/TRANSFER) or the proposedChanges.departmentId (CREATE). listApprovals
     * already hides out-of-scope rows; this closes the direct-by-id endpoints too.
     */
    private async assertReviewerDeptScope(currentUser: AuthenticatedUser, proposal: any) {
        if (currentUser.role !== UserRole.ADMIN) return; // FINANCE / SUPER_ADMIN org-wide
        const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
        let targetDept: string | null = null;
        if (proposal.fixedAssetId) {
            const asset = await this.prisma.fixedAsset.findUnique({
                where: { id: proposal.fixedAssetId },
                select: { departmentId: true },
            });
            targetDept = asset?.departmentId ?? null;
        } else {
            targetDept = (proposal.proposedChanges as any)?.departmentId ?? null;
        }
        if (!targetDept || !adminDeptIds.includes(targetDept)) {
            throw new ForbiddenException('You can only review proposals for departments you administer.');
        }
    }

    /**
     * Apply a proposal — runs the actual create/update/transfer through the
     * existing service methods so audit + notifications fire normally.
     * Reviewer cannot be the same user as the requester (no self-approval).
     */
    async approveProposal(
        currentUser: AuthenticatedUser,
        id: string,
        comment?: string,
    ) {
        // FINANCE was added to the reviewer set so the finance head can sign
        // off on associate-finance submissions. ADMIN + SUPER_ADMIN remain
        // reviewers for the existing dept / org-wide flows.
        const REVIEWER_ROLES = new Set<UserRole>([UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE]);
        if (!REVIEWER_ROLES.has(currentUser.role)) {
            throw new ForbiddenException('Only ADMIN, FINANCE, or SUPER_ADMIN can approve proposals.');
        }

        const proposal = await this.prisma.fixedAssetApproval.findUnique({ where: { id } });
        if (!proposal) throw new NotFoundException('Proposal not found');
        if (proposal.requestedById === currentUser.id) {
            throw new ForbiddenException('You cannot approve your own proposal.');
        }
        await this.assertReviewerDeptScope(currentUser, proposal);

        // Atomic flip from PENDING → APPROVED. Two reviewers approving the
        // same proposal concurrently both pass the read above; the
        // conditional updateMany ensures only one wins and the other gets a
        // clean conflict instead of applying the change twice.
        const guarded = await this.prisma.fixedAssetApproval.updateMany({
            where: { id, status: FixedAssetApprovalStatus.PENDING },
            data: {
                status: FixedAssetApprovalStatus.APPROVED,
                reviewedById: currentUser.id,
                reviewedAt: new Date(),
                reviewerComment: comment?.trim() || null,
            },
        });
        if (guarded.count === 0) {
            throw new ConflictException(
                'Proposal was already reviewed by another admin — refresh and check the current status.'
            );
        }

        // Apply the change via the existing service paths. If the apply
        // throws (e.g. the underlying asset got deleted), we roll the
        // proposal status back to PENDING so the change isn't silently
        // lost — the reviewer can investigate.
        const proposedChanges = proposal.proposedChanges as Record<string, any>;
        // Audit attribution: pass the PROPOSER (not the reviewer) as the
        // acting user, so FixedAssetEvent.performedById + transferCustodian
        // audit logs name the person who actually drafted the change. The
        // reviewer's name already lives on FixedAssetApproval.reviewedById
        // — without this, the asset's own history would lose the proposer
        // entirely and look like the reviewer authored every field.
        const proposer = await this.prisma.user.findUnique({
            where: { id: proposal.requestedById },
            select: {
                id: true, role: true, name: true, departmentId: true,
                // adminDepartments MUST be selected. All three apply paths
                // (create / update / transferCustodian) start with
                // `getAdminDepartmentIds(currentUser)`, which returns [] — not
                // null — for an ADMIN whose adminDepartments were not loaded.
                // An empty list means "administers nothing", so re-attributing
                // the apply to a proposer whose CURRENT role is ADMIN made
                // every one of their proposals permanently un-appliable, with a
                // "cannot create assets outside your departments" error naming
                // the reviewer's action rather than the missing data.
                adminDepartments: { select: { departmentId: true } },
            },
        });
        const performerForApply: AuthenticatedUser = proposer
            ? ({
                id: proposer.id,
                role: proposer.role,
                name: proposer.name,
                email: '',
                departmentId: proposer.departmentId ?? null,
                adminDepartments: proposer.adminDepartments ?? [],
              } as AuthenticatedUser)
            : currentUser;
        try {
            if (proposal.proposalType === FixedAssetProposalType.CREATE) {
                await this.assets.create(performerForApply, proposedChanges as any);
            } else if (proposal.proposalType === FixedAssetProposalType.UPDATE) {
                if (!proposal.fixedAssetId) {
                    throw new BadRequestException('UPDATE proposal missing fixedAssetId — proposal was malformed.');
                }
                await this.assets.update(performerForApply, proposal.fixedAssetId, proposedChanges, {
                    // The reviewer's approval is what authorises a money-field change.
                    reviewerRole: currentUser.role,
                });
            } else if (proposal.proposalType === FixedAssetProposalType.TRANSFER) {
                if (!proposal.fixedAssetId) {
                    throw new BadRequestException('TRANSFER proposal missing fixedAssetId — proposal was malformed.');
                }
                await this.assets.transferCustodian(
                    performerForApply,
                    proposal.fixedAssetId,
                    proposedChanges.newCustodianId,
                    proposedChanges.reason,
                );
            }
        } catch (err) {
            // Roll the proposal back to PENDING so it can be re-reviewed.
            await this.prisma.fixedAssetApproval.update({
                where: { id },
                data: {
                    status: FixedAssetApprovalStatus.PENDING,
                    reviewedById: null,
                    reviewedAt: null,
                    reviewerComment: null,
                },
            });
            throw err;
        }

        // Notify the requester their proposal was applied.
        try {
            const assetLabel = proposal.fixedAssetId
                ? (await this.prisma.fixedAsset.findUnique({ where: { id: proposal.fixedAssetId }, select: { assetTag: true } }))?.assetTag || ''
                : ((proposal.proposedChanges as any)?.name ?? '').toString().trim() || '(new asset created)';
            await this.notifications.createNotification({
                userId: proposal.requestedById,
                type: NotificationType.APPROVAL,
                title: `Proposal approved${assetLabel ? ` — ${assetLabel}` : ''}`,
                message: `${currentUser.name} approved your ${String(proposal.proposalType).toLowerCase().replace(/_/g, ' ')} proposal${comment ? ` — "${comment.trim()}"` : ''}.`,
                relatedEntityId: id,
                relatedEntityType: 'FIXED_ASSET_APPROVAL',
            });
        } catch (e) {
          // Best-effort: a notification must not fail the action that succeeded.
          // Logged rather than swallowed silently — a bare `catch {}` here meant
          // that if notifications started failing systematically, nobody would
          // ever find out.
          this.logger.warn(`Notification failed (non-fatal): ${(e as Error)?.message || e}`);
        }

        return this.prisma.fixedAssetApproval.findUnique({
            where: { id },
            include: {
                fixedAsset: { select: { id: true, assetTag: true, name: true } },
                requestedBy: { select: { id: true, name: true } },
                reviewedBy: { select: { id: true, name: true } },
            },
        });
    }

    /**
     * Reject a proposal with a required comment. The asset is unchanged;
     * the requester gets a notification with the reviewer's reason.
     */
    async rejectProposal(currentUser: AuthenticatedUser, id: string, comment: string) {
        const REVIEWER_ROLES = new Set<UserRole>([UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.FINANCE]);
        if (!REVIEWER_ROLES.has(currentUser.role)) {
            throw new ForbiddenException('Only ADMIN, FINANCE, or SUPER_ADMIN can reject proposals.');
        }
        if (!comment || !comment.trim()) {
            throw new BadRequestException('A rejection comment is required so the requester understands why.');
        }

        const proposal = await this.prisma.fixedAssetApproval.findUnique({ where: { id } });
        if (!proposal) throw new NotFoundException('Proposal not found');
        await this.assertReviewerDeptScope(currentUser, proposal);

        const guarded = await this.prisma.fixedAssetApproval.updateMany({
            where: { id, status: FixedAssetApprovalStatus.PENDING },
            data: {
                status: FixedAssetApprovalStatus.REJECTED,
                reviewedById: currentUser.id,
                reviewedAt: new Date(),
                reviewerComment: comment.trim(),
            },
        });
        if (guarded.count === 0) {
            throw new ConflictException(
                'Proposal was already reviewed — refresh to see the current status.'
            );
        }

        // Asset-side audit row only if there's an asset to log against.
        if (proposal.fixedAssetId) {
            await this.prisma.fixedAssetEvent.create({
                data: {
                    fixedAssetId: proposal.fixedAssetId,
                    eventType: FixedAssetEventType.REJECTED,
                    performedById: currentUser.id,
                    diff: { proposalId: id, proposalType: proposal.proposalType } as Prisma.InputJsonValue,
                    notes: comment.trim(),
                },
            });
        }

        try {
            // Mirror the approve-path label so the title carries the same
            // context ("Proposal not approved — FA-001") instead of a bare
            // "Proposal not approved" the requester can't place at a glance.
            const assetLabel = proposal.fixedAssetId
                ? (await this.prisma.fixedAsset.findUnique({ where: { id: proposal.fixedAssetId }, select: { assetTag: true } }))?.assetTag || ''
                : ((proposal.proposedChanges as any)?.name ?? '').toString().trim() || '(new asset)';
            await this.notifications.createNotification({
                userId: proposal.requestedById,
                type: NotificationType.WARNING,
                title: `Proposal not approved${assetLabel ? ` — ${assetLabel}` : ''}`,
                message: `${currentUser.name} turned down your ${String(proposal.proposalType).toLowerCase().replace(/_/g, ' ')} proposal — "${comment.trim()}".`,
                relatedEntityId: id,
                relatedEntityType: 'FIXED_ASSET_APPROVAL',
            });
        } catch (e) {
          // Best-effort: a notification must not fail the action that succeeded.
          // Logged rather than swallowed silently — a bare `catch {}` here meant
          // that if notifications started failing systematically, nobody would
          // ever find out.
          this.logger.warn(`Notification failed (non-fatal): ${(e as Error)?.message || e}`);
        }

        return this.prisma.fixedAssetApproval.findUnique({
            where: { id },
            include: {
                fixedAsset: { select: { id: true, assetTag: true, name: true } },
                requestedBy: { select: { id: true, name: true } },
                reviewedBy: { select: { id: true, name: true } },
            },
        });
    }

    /**
     * Edit a draft's payload. Only the original proposer can edit, and
     * only DRAFT proposals are mutable — once a proposal flips to PENDING
     * it's locked (reviewers act on the snapshot).
     *
     * Replaces proposedChanges wholesale rather than deep-merging, because
     * the form sends the entire payload on every keystroke-save anyway and
     * a deep-merge here would surprise users who tried to clear a field
     * by setting it to null.
     */
    async updateDraft(
        currentUser: AuthenticatedUser,
        id: string,
        proposedChanges: Record<string, any>,
    ) {
        const proposal = await this.prisma.fixedAssetApproval.findUnique({ where: { id } });
        if (!proposal) throw new NotFoundException('Draft not found.');
        if (proposal.requestedById !== currentUser.id) {
            throw new ForbiddenException('Only the original proposer can edit a draft.');
        }
        if (proposal.status !== FixedAssetApprovalStatus.DRAFT) {
            throw new BadRequestException('Only DRAFT proposals can be edited. Submitted proposals are locked.');
        }
        if (!proposedChanges || typeof proposedChanges !== 'object') {
            throw new BadRequestException('proposedChanges must be a non-empty object.');
        }
        return this.prisma.fixedAssetApproval.update({
            where: { id },
            data: { proposedChanges: proposedChanges as Prisma.InputJsonValue },
            include: {
                fixedAsset: { select: { id: true, assetTag: true, name: true } },
                requestedBy: { select: { id: true, name: true } },
            },
        });
    }

    /**
     * Promote a DRAFT to PENDING. This is the moment full validation
     * runs — partial drafts fail here and the proposer is told which
     * field is missing. Once in PENDING the reviewer queue surfaces it.
     */
    async submitDraft(currentUser: AuthenticatedUser, id: string) {
        const proposal = await this.prisma.fixedAssetApproval.findUnique({ where: { id } });
        if (!proposal) throw new NotFoundException('Draft not found.');
        if (proposal.requestedById !== currentUser.id) {
            throw new ForbiddenException('Only the original proposer can submit a draft.');
        }
        if (proposal.status !== FixedAssetApprovalStatus.DRAFT) {
            throw new BadRequestException('Only DRAFT proposals can be submitted.');
        }

        const changes = (proposal.proposedChanges ?? {}) as Record<string, any>;
        const missing = this.completenessGate(proposal.proposalType, changes);
        if (missing) {
            throw new BadRequestException(
                `Cannot submit for approval — missing required field: ${missing}. Open the draft and fill it in.`
            );
        }

        const updated = await this.prisma.fixedAssetApproval.update({
            where: { id },
            data: { status: FixedAssetApprovalStatus.PENDING },
            include: {
                fixedAsset: { select: { id: true, assetTag: true, name: true } },
                requestedBy: { select: { id: true, name: true } },
            },
        });

        // Mirror the submission-time side effects (audit + reviewer fan-out).
        if (updated.fixedAssetId) {
            await this.prisma.fixedAssetEvent.create({
                data: {
                    fixedAssetId: updated.fixedAssetId,
                    eventType: FixedAssetEventType.APPROVAL_REQUESTED,
                    performedById: currentUser.id,
                    diff: { proposalId: updated.id, proposalType: updated.proposalType, changes } as Prisma.InputJsonValue,
                },
            });
        }
        try {
            // Narrowed to FINANCE — the only reviewer role with a review page.
            const reviewers = await this.prisma.user.findMany({
                where: { role: UserRole.FINANCE, isActive: true, deletedAt: null },
                select: { id: true },
            });
            // Same as the submit path: fall back to the proposed name rather
            // than a placeholder every pending proposal shares.
            const label = updated.fixedAsset?.assetTag
                || ((updated.proposedChanges as any)?.name ?? '').toString().trim()
                || '(new asset)';
            await this.notifications.createManyNotifications(
                reviewers
                    .filter((r: { id: string }) => r.id !== currentUser.id)
                    .map((r: { id: string }) => ({
                        userId: r.id,
                        type: NotificationType.INFO,
                        title: `Asset proposal to review — ${label}`,
                        message: `${currentUser.name} submitted an asset ${String(updated.proposalType).toLowerCase().replace(/_/g, ' ')} proposal for ${label}. Please review it.`,
                        relatedEntityId: updated.id,
                        relatedEntityType: 'FIXED_ASSET_APPROVAL',
                    })),
            );
        } catch (e) {
          // Best-effort: a notification must not fail the action that succeeded.
          // Logged rather than swallowed silently — a bare `catch {}` here meant
          // that if notifications started failing systematically, nobody would
          // ever find out.
          this.logger.warn(`Notification failed (non-fatal): ${(e as Error)?.message || e}`);
        }

        return updated;
    }

    /**
     * Delete a draft. Only the proposer can, only while DRAFT.
     * Submitted proposals are NOT deletable — they must be approved or
     * rejected so the audit trail stays intact.
     */
    async deleteDraft(currentUser: AuthenticatedUser, id: string) {
        const proposal = await this.prisma.fixedAssetApproval.findUnique({ where: { id } });
        if (!proposal) throw new NotFoundException('Draft not found.');
        if (proposal.requestedById !== currentUser.id) {
            throw new ForbiddenException('Only the original proposer can delete a draft.');
        }
        if (proposal.status !== FixedAssetApprovalStatus.DRAFT) {
            throw new BadRequestException('Only DRAFT proposals can be deleted.');
        }
        await this.prisma.fixedAssetApproval.delete({ where: { id } });
        return { ok: true };
    }
}
