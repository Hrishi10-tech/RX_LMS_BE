import { Controller, Get, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { AuthenticatedUser } from '../common/interfaces';
import { UserRole } from '@prisma/client';
import { AdminDashboardService } from './admin-dashboard.service';
import { SuperAdminDashboardService } from './super-admin-dashboard.service';

@Controller('admin/dashboard')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
export class AdminDashboardController {
  constructor(
    private adminDashboard: AdminDashboardService,
    private superAdminDashboard: SuperAdminDashboardService,
  ) {}

  @Get('dept')
  getDeptStats(@CurrentUser() currentUser: AuthenticatedUser) {
    return this.adminDashboard.getDeptStats(currentUser);
  }

  @Get()
  @Roles(UserRole.SUPER_ADMIN)
  getGlobalStats() {
    return this.superAdminDashboard.getGlobalStats();
  }
}
