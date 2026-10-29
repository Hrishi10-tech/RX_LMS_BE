import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class ProjectsService {
  constructor(private readonly prisma: PrismaClient) {}

  // Cheap validation helpers — the service is called from a controller
  // that accepts `Body() : { name: string }` with no class-validator
  // pipe, so the rules live here.
  private validateName(name: unknown): string {
    if (typeof name !== 'string') throw new BadRequestException('Project name must be a string.');
    const trimmed = name.trim();
    if (!trimmed) throw new BadRequestException('Project name cannot be blank.');
    if (trimmed.length > 120) throw new BadRequestException('Project name must be 120 characters or fewer.');
    return trimmed;
  }

  async findAll(filters?: { take?: number; skip?: number; search?: string; isActive?: boolean }) {
    // No pagination/filter params → return the full Project[] (back-compat for
    // dropdown consumers that call cachedGet('/projects') without a query).
    const hasFilters =
      filters &&
      (filters.take !== undefined ||
        filters.skip !== undefined ||
        (filters.search && filters.search.trim()) ||
        filters.isActive !== undefined);
    if (!hasFilters) {
      // `select` (not the full row): every project consumer — the projects
      // page, the BOM/indent/request dropdowns — reads only id/name/isActive/
      // createdAt. `updatedAt` is read by no consumer; dropped.
      return this.prisma.project.findMany({
        select: { id: true, name: true, isActive: true, createdAt: true },
      });
    }

    const where: any = {};
    const s = filters!.search?.trim();
    if (s) where.name = { contains: s, mode: 'insensitive' };
    if (filters!.isActive !== undefined) where.isActive = filters!.isActive;

    const take = Math.min(filters!.take || 200, 500);
    const skip = filters!.skip || 0;

    const [items, total] = await Promise.all([
      this.prisma.project.findMany({
        where,
        take,
        skip,
        orderBy: { createdAt: 'desc' },
        select: { id: true, name: true, isActive: true, createdAt: true },
      }),
      this.prisma.project.count({ where }),
    ]);
    return { items, total };
  }

  async findOne(id: string) {
    const project = await this.prisma.project.findUnique({
      where: { id },
    });
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  async create(data: { name: string }) {
    const name = this.validateName(data.name);
    return this.prisma.project.create({ data: { name } });
  }

  async update(id: string, data: { name?: string; isActive?: boolean }) {
    const project = await this.prisma.project.findUnique({ where: { id } });
    if (!project) throw new NotFoundException('Project not found');
    const updateData: { name?: string; isActive?: boolean } = {};
    if (data.name !== undefined) updateData.name = this.validateName(data.name);
    if (data.isActive !== undefined) {
      if (typeof data.isActive !== 'boolean') {
        throw new BadRequestException('isActive must be a boolean.');
      }
      updateData.isActive = data.isActive;
    }
    return this.prisma.project.update({ where: { id }, data: updateData });
  }

  async delete(id: string) {
    // Block deletion when the project is still linked to live work.
    // Indent / ComponentRequest / BomList all use `onDelete: SetNull` on
    // projectId, so a delete silently un-orphans live records and the
    // audit trail loses the project name. Refuse the delete in that
    // case and surface the count so the caller knows what to clean up.
    const project = await this.prisma.project.findUnique({ where: { id } });
    if (!project) throw new NotFoundException('Project not found');
    const [indents, requests, boms] = await Promise.all([
      this.prisma.indent.count({ where: { projectId: id } }),
      this.prisma.componentRequest.count({ where: { projectId: id } }),
      this.prisma.bomList.count({ where: { projectId: id } }),
    ]);
    const total = indents + requests + boms;
    if (total > 0) {
      throw new ConflictException(
        `Cannot delete project "${project.name}" — still linked to ${indents} indent(s), ${requests} request(s), ${boms} BOM(s). Mark inactive instead, or reassign the records first.`,
      );
    }
    return this.prisma.project.delete({ where: { id } });
  }
}
