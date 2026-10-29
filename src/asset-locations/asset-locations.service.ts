import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CreateAssetLocationDto, UpdateAssetLocationDto } from './dto';

/**
 * Master list of physical rooms — labs, offices, storerooms, corridors,
 * off-site warehouses. Two things point at it: a FixedAsset sits in one,
 * and (see User.labId) a person works in one.
 *
 * Curated, NOT derived from Department. An earlier version mirrored every
 * Department into this table on read, so "Software" and "Electronic"
 * appeared as labs automatically. That was wrong for real orgs: one room
 * holds several departments (compliance + UI devs share a lab), one
 * department spreads across rooms (the documentation team sits in three),
 * and plenty of rooms map to no department at all (HR, marketing, the
 * finance office). Rooms are their own dimension, so Super Admin curates
 * the list on /super-admin/labs and nothing is invented behind their back.
 *
 * `departmentId` survives as an optional tag — purely a grouping hint for
 * pickers and never a restriction on who can be placed in the room.
 *
 * Assets store `location` as a STRING snapshot alongside the FK, so
 * renaming or removing a row here never rewrites asset history.
 *
 * Access:
 *   - Read  → anyone authenticated (asset modal in propose mode needs the list)
 *   - Write → SUPER_ADMIN + FINANCE (controller-level gate)
 */
@Injectable()
export class AssetLocationsService {
  constructor(private prisma: PrismaClient) {}

  async findAll(opts: { includeInactive?: boolean } = {}) {
    const rows = await this.prisma.assetLocation.findMany({
      where: opts.includeInactive ? undefined : { isActive: true },
      include: {
        departments: { select: { department: { select: { id: true, name: true } } } },
        // Occupancy, so the management screen can disable Delete on a room
        // that still holds assets and warn about the people in it — rather
        // than letting the user click Delete and eat a server error.
        _count: { select: { fixedAssets: true, users: true } },
      },
      orderBy: { name: 'asc' },
    });
    return rows.map(AssetLocationsService.flatten);
  }

  async findOne(id: string) {
    const row = await this.prisma.assetLocation.findUnique({
      where: { id },
      include: { departments: { select: { department: { select: { id: true, name: true } } } } },
    });
    if (!row) throw new NotFoundException('Location not found.');
    return AssetLocationsService.flatten(row);
  }

  /**
   * Flatten the join rows so callers see `departments: [{id, name}]` instead
   * of `[{department: {...}}]`. The join table is a storage detail; leaking
   * its shape would put it in three different UIs.
   */
  private static flatten<T extends { departments?: { department: { id: string; name: string } }[] }>(row: T) {
    return { ...row, departments: (row.departments ?? []).map(d => d.department) };
  }

  /**
   * Reject unknown department ids up front. One query for the whole list, so
   * tagging a room with five departments doesn't cost five round-trips.
   */
  private async assertDepartmentsExist(ids?: string[]): Promise<void> {
    if (!ids?.length) return;
    const found = await this.prisma.department.count({ where: { id: { in: ids } } });
    if (found !== ids.length) {
      throw new BadRequestException('One or more departments no longer exist. Refresh and pick again.');
    }
  }

  async create(dto: CreateAssetLocationDto) {
    const name = dto.name?.trim();
    if (!name) throw new BadRequestException('Name is required.');

    await this.assertDepartmentsExist(dto.departmentIds);

    try {
      return AssetLocationsService.flatten(await this.prisma.assetLocation.create({
        data: {
          name,
          isActive: dto.isActive ?? true,
          departments: dto.departmentIds?.length
            ? { create: dto.departmentIds.map(departmentId => ({ departmentId })) }
            : undefined,
        },
        include: { departments: { select: { department: { select: { id: true, name: true } } } } },
      }));
    } catch (e: any) {
      if (e?.code === 'P2002') {
        throw new ConflictException(`A location named "${name}" already exists.`);
      }
      throw e;
    }
  }

  async update(id: string, dto: UpdateAssetLocationDto) {
    await this.findOne(id);

    await this.assertDepartmentsExist(dto.departmentIds);

    const newName = dto.name?.trim();
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Tags are replaced wholesale when `departmentIds` is present, and
        // left alone when it is omitted — so a caller updating only the name
        // can't accidentally wipe them. An explicit [] clears them.
        if (dto.departmentIds !== undefined) {
          await tx.assetLocationDepartment.deleteMany({ where: { locationId: id } });
          if (dto.departmentIds.length) {
            await tx.assetLocationDepartment.createMany({
              data: dto.departmentIds.map(departmentId => ({ locationId: id, departmentId })),
              skipDuplicates: true,
            });
          }
        }
        const row = await tx.assetLocation.update({
          where: { id },
          data: { name: newName, isActive: dto.isActive },
          include: { departments: { select: { department: { select: { id: true, name: true } } } } },
        });
        // Rename propagation: assets store a denormalized `location` name
        // alongside the `locationId` FK. When the lab is renamed, sync that
        // snapshot on every asset pointing here so lists/CSV don't go stale.
        if (newName) {
          await tx.fixedAsset.updateMany({
            where: { locationId: id },
            data: { location: newName },
          });
        }
        return AssetLocationsService.flatten(row);
      });
    } catch (e: any) {
      if (e?.code === 'P2002') {
        throw new ConflictException('A location with that name already exists.');
      }
      throw e;
    }
  }

  /**
   * Remove a location. Blocked while any fixed asset still references it
   * (locationId FK) — deleting would orphan those rows' location. Finance
   * should reassign those assets first, or soft-disable (isActive=false)
   * to just hide the entry from future pickers.
   */
  async remove(id: string) {
    await this.findOne(id);
    const inUse = await this.prisma.fixedAsset.count({ where: { locationId: id } });
    if (inUse > 0) {
      throw new ConflictException(
        `This location is assigned to ${inUse} asset${inUse === 1 ? '' : 's'}. Reassign or disable it instead of deleting.`,
      );
    }
    // People are NOT a blocker the way assets are: an asset in a room is a
    // physical record that would be falsified by moving it, whereas a person
    // is simply re-homed. The FK is ON DELETE SET NULL, so occupants become
    // unassigned. Report how many so the UI can tell the truth about it.
    const unassigned = await this.prisma.user.count({ where: { labId: id } });
    await this.prisma.assetLocation.delete({ where: { id } });
    return { ok: true, unassignedUsers: unassigned };
  }
}
