import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles } from '../common/decorators';
import { AssetLocationsService } from './asset-locations.service';
import { CreateAssetLocationDto, UpdateAssetLocationDto } from './dto';

/**
 * Read open to any authenticated user — the asset-propose modal needs
 * the location dropdown to render for every proposing role (inventory
 * admin, associate finance, finance, super-admin).
 *
 * Write restricted to SUPER_ADMIN + FINANCE. Adding/deleting a location
 * is a finance-policy decision (it changes the dropdown for everyone
 * org-wide); it shouldn't be done by individual proposers.
 */
@Controller('asset-locations')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AssetLocationsController {
  constructor(private readonly locations: AssetLocationsService) {}

  @Get()
  findAll(@Query('includeInactive') includeInactive?: string) {
    return this.locations.findAll({ includeInactive: includeInactive === 'true' });
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.locations.findOne(id);
  }

  @Post()
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  create(@Body() dto: CreateAssetLocationDto) {
    return this.locations.create(dto);
  }

  @Patch(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  update(@Param('id') id: string, @Body() dto: UpdateAssetLocationDto) {
    return this.locations.update(id, dto);
  }

  @Delete(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  remove(@Param('id') id: string) {
    return this.locations.remove(id);
  }
}
