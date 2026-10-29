import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';

@Injectable()
export class CustomColumnService {
  constructor(private prisma: PrismaClient) {}

  async create(currentUser: AuthenticatedUser, data: { name: string; fieldType?: string; visibility?: string; visibleToRoles?: string[]; visibleToDepts?: string[]; filterOptions?: string[] }) {
    return this.prisma.customColumn.create({
      data: {
        name: data.name,
        fieldType: data.fieldType || 'text',
        createdById: currentUser.id,
        visibility: data.visibility || 'private',
        visibleToRoles: data.visibleToRoles || [],
        visibleToDepts: data.visibleToDepts || [],
        filterOptions: data.filterOptions || [],
      },
    });
  }

  async updateColumn(currentUser: AuthenticatedUser, columnId: string, data: { name?: string; fieldType?: string; visibility?: string; visibleToRoles?: string[]; visibleToDepts?: string[]; filterOptions?: string[] }) {
    const col = await this.prisma.customColumn.findUnique({ where: { id: columnId } });
    if (!col) throw new NotFoundException('Column not found');
    if (col.createdById !== currentUser.id && currentUser.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Only the creator can edit this column');
    }
    const updateData: any = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.fieldType !== undefined) updateData.fieldType = data.fieldType;
    if (data.visibility !== undefined) updateData.visibility = data.visibility;
    if (data.visibleToRoles !== undefined) updateData.visibleToRoles = data.visibleToRoles;
    if (data.visibleToDepts !== undefined) updateData.visibleToDepts = data.visibleToDepts;
    if (data.filterOptions !== undefined) updateData.filterOptions = data.filterOptions;
    return this.prisma.customColumn.update({ where: { id: columnId }, data: updateData });
  }

  /**
   * Returns columns visible to the current user:
   * - Columns created by user (always visible)
   * - Columns with visibility = 'all'
   * - Columns where user's role is in visibleToRoles
   * - Columns where user's departmentId is in visibleToDepts
   */
  async findAll(currentUser: AuthenticatedUser) {
    const columns = await this.prisma.customColumn.findMany({
      where: {
        OR: [
          { createdById: currentUser.id },
          { visibility: 'all' },
          { visibleToRoles: { has: currentUser.role } },
          ...(currentUser.departmentId ? [{ visibleToDepts: { has: currentUser.departmentId } }] : []),
        ],
      },
      orderBy: { createdAt: 'asc' },
      include: { createdBy: { select: { name: true } } },
    });
    return columns;
  }

  async delete(currentUser: AuthenticatedUser, columnId: string) {
    const col = await this.prisma.customColumn.findUnique({ where: { id: columnId } });
    if (!col) throw new NotFoundException('Column not found');
    if (col.createdById !== currentUser.id && currentUser.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Only the creator can delete this column');
    }
    await this.prisma.customColumn.delete({ where: { id: columnId } });
    return { message: 'Column deleted' };
  }

  async setValues(currentUser: AuthenticatedUser, columnId: string, values: { inventoryItemId: string; value: string }[]) {
    const col = await this.prisma.customColumn.findUnique({ where: { id: columnId } });
    if (!col) throw new NotFoundException('Column not found');

    for (const v of values) {
      await this.prisma.customColumnValue.upsert({
        where: { customColumnId_inventoryItemId: { customColumnId: columnId, inventoryItemId: v.inventoryItemId } },
        update: { value: v.value },
        create: { customColumnId: columnId, inventoryItemId: v.inventoryItemId, value: v.value },
      });
    }

    // A custom column holds data ABOUT the item, so typing into one is editing
    // the item — the "Last Edited" column has to move, or a change the user can
    // see on the row would leave no trace in the column that exists to find it.
    // The value lives on a child table, so the parent needs stamping directly.
    if (values.length > 0) {
      await this.prisma.inventoryItem.updateMany({
        where: { id: { in: values.map((v) => v.inventoryItemId) } },
        data: { lastEditedAt: new Date(), lastEditedById: currentUser.id },
      });
    }

    return { updatedCount: values.length };
  }
}
