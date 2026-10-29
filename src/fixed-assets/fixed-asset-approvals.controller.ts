import { Controller, Delete, Get, Patch, Post, Param, Body, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, FixedAssetApprovalStatus } from '@prisma/client';
import { FixedAssetApprovalsService } from './fixed-asset-approvals.service';
import { SubmitAssetProposalDto, EditAssetProposalDto, ApproveProposalDto, RejectProposalDto } from './dto';

/**
 * Fixed-asset approval queue.
 *
 * Approval flow added for the finance workflow:
 *   - ASSOCIATE_FINANCE submits CREATE / UPDATE / TRANSFER proposals
 *     (they can't mutate assets directly — they're read-only on the
 *     asset CRUD endpoints).
 *   - FINANCE (the finance head) reviews and approves/rejects.
 *   - ADMIN + SUPER_ADMIN remain reviewers too for dept-scoped + org-wide
 *     workflows that pre-date the finance lane.
 *
 * Self-approval is blocked at the service layer regardless of role.
 *
 * Route prefix is `/fixed-assets/approvals` and is registered BEFORE the
 * `/:id` routes in the asset controller, so Nest's route ordering takes
 * the specific path first.
 */
@Controller('fixed-assets/approvals')
@UseGuards(JwtAuthGuard, RolesGuard)
export class FixedAssetApprovalsController {
    constructor(private readonly service: FixedAssetApprovalsService) {}

    @Post()
    @Roles(
        UserRole.SUPER_ADMIN,
        UserRole.ADMIN,
        UserRole.INVENTORY,
        UserRole.MANAGER,
        UserRole.USER,
        UserRole.LAB,
        // Finance lane: associate finance submits, finance head reviews.
        // Both roles are submitters; only FINANCE+ADMIN+SUPER_ADMIN review.
        UserRole.FINANCE,
        UserRole.ASSOCIATE_FINANCE,
    )
    submit(
        @CurrentUser() user: any,
        @Body() body: SubmitAssetProposalDto,
    ) {
        return this.service.submitProposal(user, body);
    }

    /**
     * Edit a draft's payload. Only the proposer can edit, only DRAFT
     * proposals can be edited.
     */
    @Patch(':id')
    @Roles(
        UserRole.SUPER_ADMIN,
        UserRole.ADMIN,
        UserRole.INVENTORY,
        UserRole.MANAGER,
        UserRole.USER,
        UserRole.LAB,
        UserRole.FINANCE,
        UserRole.ASSOCIATE_FINANCE,
    )
    updateDraft(
        @CurrentUser() user: any,
        @Param('id') id: string,
        @Body() body: EditAssetProposalDto,
    ) {
        return this.service.updateDraft(user, id, body?.proposedChanges);
    }

    /**
     * Promote a DRAFT to PENDING. Triggers the full-completeness gate;
     * partial drafts get rejected here.
     */
    @Post(':id/submit')
    @Roles(
        UserRole.SUPER_ADMIN,
        UserRole.ADMIN,
        UserRole.INVENTORY,
        UserRole.MANAGER,
        UserRole.USER,
        UserRole.LAB,
        UserRole.FINANCE,
        UserRole.ASSOCIATE_FINANCE,
    )
    submitDraft(@CurrentUser() user: any, @Param('id') id: string) {
        return this.service.submitDraft(user, id);
    }

    /**
     * Delete a draft. Only the proposer, only DRAFT.
     */
    @Delete(':id')
    @Roles(
        UserRole.SUPER_ADMIN,
        UserRole.ADMIN,
        UserRole.INVENTORY,
        UserRole.MANAGER,
        UserRole.USER,
        UserRole.LAB,
        UserRole.FINANCE,
        UserRole.ASSOCIATE_FINANCE,
    )
    deleteDraft(@CurrentUser() user: any, @Param('id') id: string) {
        return this.service.deleteDraft(user, id);
    }

    // Integer-only badge count: PENDING proposals the caller may review.
    // Powers the Fixed Assets sidebar dot for FINANCE — the only reviewer role
    // with a fixed-assets page (ADMIN/SUPER_ADMIN review but have no such nav).
    // Static segment; there's no @Get(':id') to collide with. Scope mirrors
    // listApprovals' reviewer branch (PENDING only).
    @Get('pending-count')
    @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.FINANCE)
    pendingCount(@CurrentUser() user: any) {
        return this.service.pendingReviewCount(user);
    }

    @Get()
    @Roles(
        UserRole.SUPER_ADMIN,
        UserRole.ADMIN,
        UserRole.INVENTORY,
        UserRole.MANAGER,
        UserRole.USER,
        UserRole.LAB,
        UserRole.FINANCE,
        UserRole.ASSOCIATE_FINANCE,
    )
    list(
        @CurrentUser() user: any,
        @Query('status') status?: FixedAssetApprovalStatus,
    ) {
        return this.service.listApprovals(user, { status });
    }

    @Post(':id/approve')
    // Finance head joins the reviewer set so they can approve the
    // associate-finance pipeline. Service enforces no-self-approval.
    @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.FINANCE)
    approve(
        @CurrentUser() user: any,
        @Param('id') id: string,
        @Body() body: ApproveProposalDto,
    ) {
        return this.service.approveProposal(user, id, body?.comment);
    }

    @Post(':id/reject')
    @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.FINANCE)
    reject(
        @CurrentUser() user: any,
        @Param('id') id: string,
        @Body() body: RejectProposalDto,
    ) {
        return this.service.rejectProposal(user, id, body?.comment);
    }
}
