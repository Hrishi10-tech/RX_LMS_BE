import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser, Public } from '../common/decorators';
import { UserRole } from '@prisma/client';
import { ApprovalPolicyService } from './approval-policy.service';
import { UpdateApprovalPolicyDto } from './dto/approval-policy.dto';

@Controller('settings')
export class SettingsController {
  constructor(private readonly policy: ApprovalPolicyService) {}

  /**
   * PUBLIC on purpose — this is policy, not data. The frontend needs it to
   * decide whether to render a CEO approval cell at all, and it reads it at app
   * start (before any indent list loads), same as GET /fx/rates.
   *
   * Exists so the CEO-approval rule has exactly ONE source of truth. Mirroring
   * the flag into a build-time frontend constant would let the two drift: the
   * UI would show "CEO approval pending" for an indent the backend has already
   * waved through, or worse, show "not required" while the backend refuses to
   * pay it — a stuck indent with no visible reason.
   */
  @Public() // main.tsx reads it BEFORE React mounts, so the CEO-approval rule has one source of truth
  @Get('approval-policy')
  async getApprovalPolicy() {
    const { ceoApprovalRequired, ceoApprovalThreshold } = await this.policy.get();
    return { data: { ceoApprovalRequired, ceoApprovalThreshold } };
  }

  /**
   * The same policy with who last changed it and when — for the Settings
   * screen. Separate from the public read so the anonymous bootstrap above
   * does not hand out a staff name.
   */
  @Get('approval-policy/detail')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async getApprovalPolicyDetail() {
    return { data: await this.policy.getDetailed() };
  }

  /**
   * Change the policy. Super Admin only: it decides which indents need a second
   * signature, so it sits with the role that already owns departments, roles
   * and the database screen rather than with Finance.
   */
  @Patch('approval-policy')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async updateApprovalPolicy(@CurrentUser() user: any, @Body() dto: UpdateApprovalPolicyDto) {
    return { data: await this.policy.update(dto, user) };
  }
}
