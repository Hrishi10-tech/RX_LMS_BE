import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, AssetCategory } from '@prisma/client';
import { FixedAssetCustomFieldsService } from './fixed-asset-custom-fields.service';
import { CreateCustomFieldDto, UpdateCustomFieldDto } from './dto';

/**
 * CRUD for custom field DEFINITIONS. Field VALUES are written via the
 * existing asset PATCH endpoint (`PATCH /fixed-assets/:id` with a
 * `customValues` field in the body — see fixed-assets.service.update).
 *
 * Definitions live under `/fixed-assets/custom-fields` to keep the
 * namespacing clear: definitions = schema-like config, values = data.
 */
@Controller('fixed-assets/custom-fields')
@UseGuards(JwtAuthGuard, RolesGuard)
export class FixedAssetCustomFieldsController {
    constructor(private readonly service: FixedAssetCustomFieldsService) {}

    // Definitions are world-readable (any logged-in user fetching the asset
    // detail page needs them to render the dynamic form). Modification is
    // admin-only via the service's assertAdmin().
    @Get()
    @Roles(
        UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY,
        UserRole.PROCUREMENT, UserRole.MANAGER, UserRole.USER, UserRole.LAB,
        // Finance + Associate Finance need this for the asset proposal
        // modal — the Specifications block reads field definitions to
        // render dynamic inputs. Locking them out 403'd the modal load.
        UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE,
    )
    list(@Query('category') category?: AssetCategory) {
        return this.service.listForCategory(category);
    }

    @Post()
    @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
    create(@CurrentUser() user: any, @Body() body: CreateCustomFieldDto) {
        return this.service.createField(user, body);
    }

    @Patch(':id')
    @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
    update(@CurrentUser() user: any, @Param('id') id: string, @Body() body: UpdateCustomFieldDto) {
        return this.service.updateField(user, id, body);
    }

    @Delete(':id')
    @Roles(UserRole.SUPER_ADMIN)
    remove(@CurrentUser() user: any, @Param('id') id: string) {
        return this.service.deleteField(user, id);
    }
}
