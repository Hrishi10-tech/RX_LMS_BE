import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { LOW_STOCK_THRESHOLD } from '../common/config/thresholds';

/**
 * Department-scoped dashboard stats for ADMIN role. The caller must be in at
 * least one admin department — otherwise an empty result is returned so the UI
 * renders an empty state instead of breaking on missing data.
 */
@Injectable()
export class AdminDashboardService {
  // Module-level 30s cache. The dashboard fires ~13 parallel queries per hit;
  // multiple admins hitting at once OR a single admin double-mounting in dev
  // would multiply that by N for sub-second-fresh data nobody asked for.
  // Cache key is the sorted dept-id set, so a manager who later admins another
  // department doesn't see another admin's stale numbers.
  private statsCache = new Map<string, { expires: number; value: any }>();
  private static STATS_TTL_MS = 30_000;

  constructor(private prisma: PrismaClient) {}

  async getDeptStats(currentUser: AuthenticatedUser) {
    const deptIds = (currentUser.adminDepartments || []).map((ad) => ad.departmentId);
    if (deptIds.length === 0) return { departments: [], users: 0, pendingApprovals: 0 };

    const cacheKey = [...deptIds].sort().join(',');
    const hit = this.statsCache.get(cacheKey);
    const now = Date.now();
    if (hit && hit.expires > now) return hit.value;

    const deptFilter = { departmentId: { in: deptIds } };

    const [
      departments,
      users,
      managers,
      regularUsers,
      pendingApprovals,
      inventoryItems,
      lowStock,
      outOfStock,
      requestsByStatus,
      indentsByStatus,
      overdueRequests,
      recentRequests,
      recentIndents,
    ] = await Promise.all([
      this.prisma.department.findMany({ where: { id: { in: deptIds } }, include: { children: true } }),
      this.prisma.user.count({ where: deptFilter }),
      this.prisma.user.count({ where: { ...deptFilter, role: 'MANAGER' } }),
      this.prisma.user.count({ where: { ...deptFilter, role: 'USER' } }),
      this.prisma.indent.count({ where: { ...deptFilter, status: 'PENDING', techApprovalStatus: 'PENDING' } }),
      this.prisma.inventoryItem.findMany({ where: deptFilter, select: { id: true, name: true, stock: true, unit: true, status: true, category: true } }),
      this.prisma.inventoryItem.count({ where: { ...deptFilter, stock: { gt: 0, lt: LOW_STOCK_THRESHOLD } } }),
      this.prisma.inventoryItem.count({ where: { ...deptFilter, stock: 0 } }),
      this.prisma.componentRequest.groupBy({ by: ['status'], where: deptFilter, _count: true }),
      this.prisma.indent.groupBy({ by: ['status'], where: deptFilter, _count: true, _sum: { grandTotal: true } }),
      this.prisma.componentRequest.count({ where: { ...deptFilter, status: 'OVERDUE' } }),
      this.prisma.componentRequest.findMany({
        where: deptFilter, orderBy: { createdAt: 'desc' }, take: 10,
        include: { inventoryItem: { select: { name: true } }, createdBy: { select: { name: true } } },
      }),
      this.prisma.indent.findMany({
        where: deptFilter, orderBy: { createdAt: 'desc' }, take: 10,
        include: { project: { select: { name: true } }, createdBy: { select: { name: true } } },
      }),
    ]);

    const totalStock = inventoryItems.reduce((s, i) => s + Number(i.stock), 0);
    const getReqCount = (s: string) => requestsByStatus.find(r => r.status === s)?._count || 0;
    // "Currently issued" = items physically in a user's hands right now,
    // including RETURN_REQUESTED (return raised but inventory hasn't taken it
    // back yet). Matches the History page's identically labelled filter and the
    // super-admin dashboard. Excludes RETURNED (already back on the shelf).
    const currentlyIssued = getReqCount('IN_USE') + getReqCount('OVERDUE') + getReqCount('RETURN_REQUESTED');
    const activeIndents = indentsByStatus.filter(i => !['RECEIVED', 'REJECTED', 'CANCELLED'].includes(i.status)).reduce((s, i) => s + i._count, 0);

    const result = {
      departments: departments.map(d => ({ id: d.id, name: d.name, childCount: d.children.length })),
      users,
      managers,
      regularUsers,
      pendingApprovals,
      totalItems: inventoryItems.length,
      totalStock: Math.round(totalStock),
      lowStock,
      outOfStock,
      currentlyIssued,
      overdueRequests,
      activeIndents,
      requestBreakdown: requestsByStatus.map(r => ({ status: r.status, count: r._count })),
      indentBreakdown: indentsByStatus.map(i => ({ status: i.status, count: i._count, spend: i._sum?.grandTotal || 0 })),
      recentRequests: recentRequests.map(r => ({ id: r.id, serialNo: r.serialNo, item: (r as any).inventoryItem?.name, by: r.createdBy?.name, status: r.status, date: r.createdAt })),
      recentIndents: recentIndents.map(i => ({ id: i.id, serialNo: i.serialNo, project: i.project?.name, by: i.createdBy?.name, status: i.status, total: i.grandTotal, currency: i.currency, date: i.createdAt })),
    };

    this.statsCache.set(cacheKey, { expires: now + AdminDashboardService.STATS_TTL_MS, value: result });
    return result;
  }
}
