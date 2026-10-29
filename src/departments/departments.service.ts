import { Injectable, Logger, NotFoundException, BadRequestException, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CreateDepartmentDto, UpdateDepartmentDto } from './dto';
import { ensureRoleHomeDepartments } from '../common/config/role-home-departments';

@Injectable()
export class DepartmentsService implements OnModuleInit {
  private readonly logger = new Logger(DepartmentsService.name);

  constructor(private prisma: PrismaClient) {}

  /** Finance, Procurement and Inventory exist as departments — see role-home-departments. */
  async onModuleInit() {
    await ensureRoleHomeDepartments(this.prisma, this.logger);
  }

  /**
   * Creates a new department.
   * @param createDepartmentDto Department details.
   */
  /**
   * Refuse a department name that already exists (case- and space-insensitive).
   *
   * Two departments called "Hardware" is the worst data state this app can
   * reach. A plain USER's inventory scope is an EXACT departmentId match — no
   * walking up or down the tree — so stock filed under one "Hardware" is
   * permanently invisible to everyone sitting in the other, while every screen
   * shows the word "Hardware" and looks correct. It cannot be found by looking;
   * it takes a query comparing ids.
   *
   * Normalised before comparing, so "Hardware ", "hardware" and "Hard  ware"
   * are all caught. A trailing space is exactly how such a duplicate gets
   * created — by pasting a name.
   *
   * Deliberately NOT a database unique constraint: existing deployments may
   * already hold duplicates, and a migration that fails on real data helps
   * nobody. This stops new ones; scripts/inventory-visibility-audit.sql finds
   * the ones already there.
   */
  private async assertNameIsFree(name: string, exceptId?: string) {
    const normalise = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
    const wanted = normalise(name ?? '');
    if (!wanted) throw new BadRequestException('A department needs a name.');

    const existing = await this.prisma.department.findMany({ select: { id: true, name: true } });
    const clash = existing.find((d) => d.id !== exceptId && normalise(d.name) === wanted);
    if (clash) {
      throw new BadRequestException(
        `A department called "${clash.name}" already exists. Two departments with the same name ` +
          `cannot be told apart on screen, and stock filed under one becomes invisible to people ` +
          `in the other. Use a distinct name, or add people and stock to the existing one.`,
      );
    }
  }

  async create(createDepartmentDto: CreateDepartmentDto) {
    await this.assertNameIsFree(createDepartmentDto.name);
    if (createDepartmentDto.parentId) {
      const parent = await this.prisma.department.findUnique({
        where: { id: createDepartmentDto.parentId },
      });
      if (!parent) {
        throw new NotFoundException('Parent department not found');
      }
    }

    return this.prisma.department.create({
      data: createDepartmentDto,
    });
  }

  /**
   * Retrieves all departments as a flat list.
   *
   * `orderBy` is not cosmetic. Without it Postgres is free to return rows in
   * whatever physical order it likes, and an UPDATE rewrites the row at the
   * end of the heap — so changing one department's approval mode silently
   * reshuffled the whole list under the user's cursor. Sorted by name, the
   * list is stable across every write.
   */
  async findAll() {
    return this.prisma.department.findMany({
      include: {
        parent: true,
      },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Updates an existing department.
   */
  async update(id: string, updateDepartmentDto: UpdateDepartmentDto) {
    const dept = await this.prisma.department.findUnique({ where: { id } });
    if (!dept) throw new NotFoundException('Department not found');

    // Renaming can create the duplicate just as easily as creating can.
    // Only when the name actually changes: every save from the Departments
    // page resends the current name, so a department that already shared its
    // name with another (legacy data) could not be toggled or moved at all.
    if (updateDepartmentDto.name !== undefined && updateDepartmentDto.name.trim() !== dept.name.trim()) {
      await this.assertNameIsFree(updateDepartmentDto.name, id);
    }

    // Re-parenting guard: prevent cycles. Setting id's parent to `parentId`
    // creates a cycle iff `id` is itself an ancestor of the proposed parent
    // (self-parent included). Walk UP from the proposed parent — if we reach
    // `id`, reject. Also confirms the proposed parent exists.
    if (updateDepartmentDto.parentId) {
      if (updateDepartmentDto.parentId === id) {
        throw new BadRequestException('A department cannot be its own parent.');
      }
      let cursor: string | null = updateDepartmentDto.parentId;
      const visited = new Set<string>();
      while (cursor) {
        if (cursor === id) {
          throw new BadRequestException('Cannot move a department under one of its own sub-departments.');
        }
        if (visited.has(cursor)) break; // defensive — bail on any pre-existing cycle
        visited.add(cursor);
        const parent = await this.prisma.department.findUnique({ where: { id: cursor }, select: { parentId: true } });
        if (!parent) throw new NotFoundException('Parent department not found');
        cursor = parent.parentId;
      }
    }

    this.logger.log(`Department ${id} updated from ${dept.name} to ${updateDepartmentDto.name ?? dept.name}`);

    return this.prisma.department.update({
      where: { id },
      data: updateDepartmentDto,
    });
  }

  /**
   * Removes a department.
   */
  async remove(id: string) {
    const dept = await this.prisma.department.findUnique({ where: { id } });
    if (!dept) throw new NotFoundException('Department not found');

    // Deleting a parent removes its sub-departments too — gather the whole
    // subtree (this department + every descendant).
    const subtree = await this.collectSubtree(id);
    const ids = subtree.map((d) => d.id);

    // Finance, Procurement and Inventory are where those roles raise their own
    // needs. Deleting one would leave them nowhere to raise under. Renaming is fine.
    const home = await this.prisma.department.findFirst({ where: { id: { in: ids }, roleHome: { not: null } }, select: { name: true } });
    if (home) {
      throw new BadRequestException(
        `"${home.name}" is the department of the ${home.name} role and cannot be deleted. It can be renamed.`,
      );
    }

    // Safety: never silently destroy real content. If any department in the
    // subtree still holds users / inventory / finance records, block with a
    // clear message so the admin reassigns them first. (adminDepartments
    // cascade-clear and assetLocations detach via SetNull, so neither blocks.)
    const [users, inventory, indents, requests, assets, boms] = await Promise.all([
      this.prisma.user.count({ where: { departmentId: { in: ids } } }),
      this.prisma.inventoryItem.count({ where: { departmentId: { in: ids } } }),
      this.prisma.indent.count({ where: { departmentId: { in: ids } } }),
      this.prisma.componentRequest.count({ where: { departmentId: { in: ids } } }),
      this.prisma.fixedAsset.count({ where: { departmentId: { in: ids } } }),
      this.prisma.bomList.count({ where: { departmentId: { in: ids } } }),
    ]);
    const blockers: string[] = [];
    if (users) blockers.push(`${users} user(s)`);
    if (inventory) blockers.push(`${inventory} inventory item(s)`);
    if (indents) blockers.push(`${indents} indent(s)`);
    if (requests) blockers.push(`${requests} component request(s)`);
    if (assets) blockers.push(`${assets} fixed asset(s)`);
    if (boms) blockers.push(`${boms} BOM list(s)`);
    if (blockers.length) {
      const scope = ids.length > 1 ? ' (or a sub-department)' : '';
      throw new BadRequestException(
        `Can't delete "${dept.name}"${scope} — still linked to ${blockers.join(', ')}. Reassign or remove them first.`,
      );
    }

    // Delete deepest-first so the self-referencing parent FK never blocks.
    const orderedIds = subtree.sort((a, b) => b.depth - a.depth).map((d) => d.id);
    await this.prisma.$transaction(
      orderedIds.map((did) => this.prisma.department.delete({ where: { id: did } })),
    );
    this.logger.log(`Deleted department "${dept.name}" + ${ids.length - 1} sub-department(s).`);
    return { id, deletedCount: ids.length };
  }

  /**
   * Collect a department and all its descendants with their depth (root = 0).
   * Loads the (small) department table once and walks in memory; a visited set
   * guards against any malformed pre-existing cycle.
   */
  private async collectSubtree(rootId: string): Promise<Array<{ id: string; name: string; depth: number }>> {
    const all = await this.prisma.department.findMany({ select: { id: true, name: true, parentId: true } });
    const out: Array<{ id: string; name: string; depth: number }> = [];
    const visited = new Set<string>();
    const walk = (nodeId: string, depth: number) => {
      if (visited.has(nodeId)) return;
      visited.add(nodeId);
      const node = all.find((d) => d.id === nodeId);
      if (!node) return;
      out.push({ id: node.id, name: node.name, depth });
      for (const child of all.filter((d) => d.parentId === nodeId)) walk(child.id, depth + 1);
    };
    walk(rootId, 0);
    return out;
  }
}
