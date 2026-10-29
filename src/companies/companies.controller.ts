import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles } from '../common/decorators';
import { UserRole } from '@prisma/client';
import { CompaniesService } from './companies.service';
import { CreateCompanyDto, UpdateCompanyDto } from './dto';

/**
 * Companies — the 2–3 sibling entities the org operates through.
 * Read is open to every role that has any asset visibility (so the
 * "Company" dropdown on the asset modal works). Write is SUPER_ADMIN
 * or FINANCE (the finance head owns the asset register — they're the
 * one tracking which company holds title to what).
 */
@Controller('companies')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CompaniesController {
  constructor(private readonly companies: CompaniesService) {}

  // Read-list — anyone authenticated (no @Roles), so the picker in the
  // asset modal works for Associate Finance + Finance + Inventory.
  @Get()
  findAll() {
    return this.companies.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.companies.findOne(id);
  }

  @Post()
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  create(@Body() dto: CreateCompanyDto) {
    return this.companies.create(dto);
  }

  @Patch(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  update(@Param('id') id: string, @Body() dto: UpdateCompanyDto) {
    return this.companies.update(id, dto);
  }

  @Delete(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  remove(@Param('id') id: string) {
    return this.companies.remove(id);
  }
}
