import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards } from '@nestjs/common';
import { UsersService } from './users.service';
import { CreateUserDto, UpdateUserDto, UpdateAssociateFinanceDto, PromoteUserDto, DemoteUserDto, AssignLabByDepartmentDto } from './dto';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole } from '@prisma/client';
import { parseTake } from '../common/utils/page-size.util';

@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard)
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * FINANCE is on this list so it can mint Associate Finance logins — the one
   * step in the delegation chain it previously had to ask a Super Admin for.
   * The service forces `role` to ASSOCIATE_FINANCE for a Finance caller and
   * refuses anything else, so the wider @Roles gate here doesn't widen what
   * Finance can actually create.
   */
  @Post()
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE)
  create(@CurrentUser() user: any, @Body() createUserDto: CreateUserDto) {
    return this.usersService.create(user, createUserDto);
  }

  /**
   * The Associate Finance roster. Declared above the `:id` routes so Nest's
   * in-order matching can't let `@Get(':id')`-shaped paths swallow it.
   */
  @Get('associate-finance')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  listAssociateFinance() {
    return this.usersService.listAssociateFinance();
  }

  /** Rename / re-email / re-password / retire one Associate Finance account. */
  @Patch('associate-finance/:id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  updateAssociateFinance(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: UpdateAssociateFinanceDto,
  ) {
    return this.usersService.updateAssociateFinance(user, id, body);
  }

  @Get('me')
  findMe(@CurrentUser() user: any) {
    return this.usersService.findMe(user.id);
  }

  @Get('directory')
  getDirectory() {
    return this.usersService.getDirectory();
  }

  @Get()
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY)
  findAll(@CurrentUser() user: any) {
    return this.usersService.findAll(user);
  }

  /**
   * Server-paginated, server-sorted, server-filtered users list. Returns
   * { items, total, counts } so the page can render a Previous/Next pager
   * AND the tab strip in one round-trip — instead of fetching every user and
   * filtering/counting in the browser. Same access scoping as findAll.
   * Orders by createdAt DESC (newest first).
   */
  @Get('paginated')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY)
  findPaginated(
    @CurrentUser() user: any,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
    @Query('role') role?: string,
    @Query('tab') tab?: string,
    @Query('search') search?: string,
  ) {
    return this.usersService.findPaginated(user, {
      take: parseTake(take),
      skip: skip ? parseInt(skip, 10) : undefined,
      role: role as UserRole | undefined,
      tab,
      search,
    });
  }

  /**
   * Bulk-assign a whole department to one room. Declared above the
   * `:id`-parameterised routes so Nest's in-order matching can't let
   * `@Post(':id/...')` swallow this literal path.
   */
  @Post('assign-lab-by-department')
  @Roles(UserRole.SUPER_ADMIN)
  assignLabByDepartment(@Body() dto: AssignLabByDepartmentDto) {
    return this.usersService.assignLabByDepartment(dto.departmentId, dto.labId ?? null);
  }

  /**
   * Reveal one user's stored password on the Super Admin users page.
   *
   * One user per request on purpose — see getVisiblePassword(). The @Roles gate
   * here and the role check in the service are both deliberate: the guard keeps
   * the request out, and the service check means the method stays safe if it is
   * ever called from somewhere other than this route.
   *
   * GET rather than POST because it reads without changing anything, and the id
   * is already in the path — no credential ever appears in a URL.
   */
  @Get(':id/password')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  getPassword(@CurrentUser() user: any, @Param('id') id: string) {
    return this.usersService.getVisiblePassword(user, id);
  }

  @Patch(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
  update(@CurrentUser() user: any, @Param('id') id: string, @Body() body: UpdateUserDto) {
    return this.usersService.updateUser(user, id, body);
  }

  /**
   * Promote a user one rung up the ladder. Both endpoint and service enforce
   * the authority matrix (USER→MANAGER: ADMIN+; MANAGER→ADMIN: SUPER_ADMIN
   * only) — the @Roles gate here is the broader of the two so the service
   * can return the more specific error message.
   */
  // FINANCE is on the gate so it can promote its OWN associates to Finance.
  // It is the broader of the two checks, as above: the service still refuses a
  // Finance caller any other promotion (MANAGER, ADMIN), so widening this does
  // not widen what Finance can actually do beyond that one step.
  @Post(':id/promote')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.FINANCE)
  promote(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: PromoteUserDto,
  ) {
    return this.usersService.promoteUser(user, id, body.role);
  }

  /**
   * Symmetric counterpart of /promote. Same role gate (the service enforces
   * the stricter ADMIN→MANAGER step is SUPER_ADMIN-only); deleting + recreating
   * a mis-promoted user isn't a real fix because it loses their audit trail.
   */
  // FINANCE here for the same reason it is on /promote: the role it can grant,
  // it can take back. The service still refuses a Finance caller every other
  // demotion.
  @Post(':id/demote')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.FINANCE)
  demote(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: DemoteUserDto,
  ) {
    return this.usersService.demoteUser(user, id, body.role, body.reassignToManagerId);
  }

  /**
   * Deactivate (the reversible "remove a user"): retires the account — dropped
   * from every assignment dropdown — but keeps the row + all history intact.
   * The service enforces the guards (no self-deactivation, no SUPER_ADMIN).
   */
  @Post(':id/deactivate')
  @Roles(UserRole.SUPER_ADMIN)
  deactivate(@CurrentUser() user: any, @Param('id') id: string) {
    return this.usersService.deactivateUser(user, id);
  }

  /** Restore a deactivated account. */
  @Post(':id/reactivate')
  @Roles(UserRole.SUPER_ADMIN)
  reactivate(@CurrentUser() user: any, @Param('id') id: string) {
    return this.usersService.reactivateUser(user, id);
  }

  @Delete(':id')
  @Roles(UserRole.SUPER_ADMIN)
  remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.usersService.deleteUser(user, id);
  }
}
