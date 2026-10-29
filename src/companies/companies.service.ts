import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CreateCompanyDto, UpdateCompanyDto } from './dto';

/**
 * Companies = the 2–3 sibling entities the org operates through.
 * Each FixedAsset is owned by exactly one Company; `Company.isOwn`
 * tells us whether the company is ours (operating) or a partner / sister
 * entity that we share assets with.
 *
 * Lightweight CRUD — read by anyone with asset visibility (so dropdowns
 * work), write restricted to SUPER_ADMIN at the controller layer.
 */
@Injectable()
export class CompaniesService {
  constructor(private prisma: PrismaClient) {}

  /**
   * List, ordered with our own companies first then partner companies
   * alphabetically. Asset counts are included so the management page
   * can show "Acme Inc · 42 assets" at a glance.
   */
  async findAll() {
    const rows = await this.prisma.company.findMany({
      include: { _count: { select: { fixedAssets: true } } },
      orderBy: [{ isOwn: 'desc' }, { name: 'asc' }],
    });
    return rows;
  }

  async findOne(id: string) {
    const row = await this.prisma.company.findUnique({
      where: { id },
      include: { _count: { select: { fixedAssets: true } } },
    });
    if (!row) throw new NotFoundException('Company not found.');
    return row;
  }

  async create(dto: CreateCompanyDto) {
    const name = dto.name?.trim();
    if (!name) throw new BadRequestException('Name is required.');
    try {
      return await this.prisma.company.create({
        data: {
          name,
          code: dto.code?.trim() || null,
          isOwn: dto.isOwn ?? true,
          description: dto.description?.trim() || null,
        },
      });
    } catch (e: any) {
      // Unique constraint on name or code.
      if (e?.code === 'P2002') {
        throw new ConflictException('A company with that name or code already exists.');
      }
      throw e;
    }
  }

  async update(id: string, dto: UpdateCompanyDto) {
    await this.findOne(id);
    try {
      return await this.prisma.company.update({
        where: { id },
        data: {
          name: dto.name?.trim(),
          code: dto.code !== undefined ? (dto.code?.trim() || null) : undefined,
          isOwn: dto.isOwn,
          description: dto.description !== undefined ? (dto.description?.trim() || null) : undefined,
        },
      });
    } catch (e: any) {
      if (e?.code === 'P2002') {
        throw new ConflictException('A company with that name or code already exists.');
      }
      throw e;
    }
  }

  async remove(id: string) {
    const company = await this.findOne(id);
    const hasAssets = await this.prisma.fixedAsset.count({ where: { companyId: id } });
    if (hasAssets > 0) {
      // Restrict delete — keeps the asset register honest. If you really
      // want the company gone, reassign the assets first.
      throw new BadRequestException(
        `Cannot delete ${company.name} — ${hasAssets} fixed asset${hasAssets === 1 ? '' : 's'} still reference${hasAssets === 1 ? 's' : ''} it. Reassign first.`
      );
    }
    await this.prisma.company.delete({ where: { id } });
    return { ok: true };
  }
}
