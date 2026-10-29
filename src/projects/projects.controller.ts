import { Controller, Get, Post, Body, Patch, Param, Delete, Query, UseGuards } from '@nestjs/common';
import { ProjectsService } from './projects.service';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles } from '../common/decorators';
import { UserRole } from '@prisma/client';
import { parseTake } from '../common/utils/page-size.util';
import { CreateProjectDto, UpdateProjectDto } from './dto';

@Controller('projects')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  // Optional server-side pagination/search. When NO query params are sent
  // (the dropdown consumers via cachedGet('/projects')), the service returns
  // the full Project[] exactly as before — back-compatible. When take/skip/
  // search/isActive are present (the Projects management page), it returns a
  // { items, total } envelope under `data`.
  @Get()
  async findAll(
    @Query('take') take?: string,
    @Query('skip') skip?: string,
    @Query('search') search?: string,
    @Query('isActive') isActive?: string,
  ) {
    return {
      message: 'Projects retrieved successfully',
      data: await this.projectsService.findAll({
        take: parseTake(take),
        skip: skip ? parseInt(skip) : undefined,
        search,
        isActive: isActive === undefined ? undefined : isActive === 'true' || isActive === '1',
      }),
    };
  }

  @Get(':id')
  async findOne(@Param('id') id: string) {
    return {
      message: 'Project retrieved successfully',
      data: await this.projectsService.findOne(id),
    };
  }

  @Post()
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY, UserRole.PROCUREMENT)
  async create(@Body() createDto: CreateProjectDto) {
    return {
      message: 'Project created successfully',
      data: await this.projectsService.create(createDto),
    };
  }

  @Patch(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY, UserRole.PROCUREMENT)
  async update(@Param('id') id: string, @Body() updateDto: UpdateProjectDto) {
    return {
      message: 'Project updated successfully',
      data: await this.projectsService.update(id, updateDto),
    };
  }

  @Delete(':id')
  // Projects are global (no department) and referenced across indents/requests/
  // inventory/BOMs — deleting one is org-wide destructive. Restricted to
  // SUPER_ADMIN / ADMIN; MANAGER / INVENTORY / PROCUREMENT keep create + tag
  // (POST/PATCH) but can no longer delete a project out from under other teams.
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
  async delete(@Param('id') id: string) {
    return {
      message: 'Project deleted successfully',
      data: await this.projectsService.delete(id),
    };
  }
}
