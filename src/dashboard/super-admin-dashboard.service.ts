import { toInr } from '../common/config/thresholds';
import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { LOW_STOCK_THRESHOLD } from '../common/config/thresholds';

/**
 * Org-wide dashboard for SUPER_ADMIN role. No department filter — returns
 * aggregate stats across the entire system.
 */
@Injectable()
export class SuperAdminDashboardService {
  constructor(private prisma: PrismaClient) {}

  async getGlobalStats() {
    const [
      totalUsers,
      usersByRole,
      totalDepartments,
      totalProjects,
      inventoryAgg,
      lowStock,
      outOfStock,
      requestsByStatus,
      indentsByStatus,
      indentSpendApproved,
      indentSpendReceived,
      awaitingPayment,
      pendingTechApproval,
      pendingCeoApproval,
      overdueRequests,
      overdueDeliveries,
      fixedAssetsByCondition,
      totalFixedAssets,
      recentIndentLogs,
      recentInventoryEvents,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.user.groupBy({ by: ['role'], _count: true }),
      this.prisma.department.count(),
      this.prisma.project.count({ where: { isActive: true } }),
      this.prisma.inventoryItem.aggregate({ _sum: { stock: true, totalReceived: true, totalIssued: true, totalReturned: true, totalDisposed: true }, _count: true }),
      this.prisma.inventoryItem.count({ where: { stock: { gt: 0, lt: LOW_STOCK_THRESHOLD } } }),
      this.prisma.inventoryItem.count({ where: { stock: 0 } }),
      this.prisma.componentRequest.groupBy({ by: ['status'], _count: true }),
      // Grouped by currency too: grandTotal is in each indent's own currency,
      // and summing them raw showed USD 3,000 as ₹3,000 (converted below).
      this.prisma.indent.groupBy({ by: ['status', 'currency'], _count: true, _sum: { grandTotal: true } }),
      this.prisma.indent.groupBy({ by: ['currency'], where: { status: { notIn: ['PENDING', 'REJECTED', 'CANCELLED'] } }, _sum: { grandTotal: true } }),
      this.prisma.indent.groupBy({ by: ['currency'], where: { status: 'RECEIVED' }, _sum: { grandTotal: true } }),
      // The tile says "waiting for Finance": that is AWAITING_PAYMENT. It
      // counted QUOTATION_IN_PROGRESS, which is still with Procurement.
      this.prisma.indent.count({ where: { status: 'AWAITING_PAYMENT' } }),
      this.prisma.indent.count({ where: { status: 'PENDING', techApprovalStatus: 'PENDING' } }),
      this.prisma.indent.count({ where: { status: 'PENDING', techApprovalStatus: 'APPROVED', ceoApprovalStatus: 'PENDING' } }),
      this.prisma.componentRequest.count({ where: { status: 'OVERDUE' } }),
      this.prisma.indent.count({ where: { status: { in: ['ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'] }, expectedDeliveryDate: { lt: new Date() } } }),
      this.prisma.fixedAsset.groupBy({ by: ['condition'], _count: true }),
      this.prisma.fixedAsset.count(),
      this.prisma.indentStatusLog.findMany({
        orderBy: { createdAt: 'desc' }, take: 10,
        include: { indent: { select: { serialNo: true, grandTotal: true, currency: true } }, changedBy: { select: { name: true } } },
      }),
      this.prisma.inventoryEvent.findMany({
        orderBy: { createdAt: 'desc' }, take: 10,
        include: { inventoryItem: { select: { name: true, unit: true } }, performedBy: { select: { name: true } } },
      }),
    ]);

    const getReqCount = (s: string) => requestsByStatus.find(r => r.status === s)?._count || 0;
    const inr = (rows: Array<{ currency: string | null; _sum: { grandTotal: unknown } }>) =>
      Math.round(rows.reduce((sum, r) => sum + toInr(Number(r._sum.grandTotal ?? 0), r.currency), 0) * 100) / 100;
    // One row per status again, with the spend in rupees.
    const pipeline = new Map<string, { status: string; count: number; spend: number }>();
    for (const g of indentsByStatus) {
      const row = pipeline.get(g.status) ?? { status: g.status, count: 0, spend: 0 };
      row.count += g._count;
      row.spend = Math.round((row.spend + toInr(Number(g._sum?.grandTotal ?? 0), g.currency)) * 100) / 100;
      pipeline.set(g.status, row);
    }
    const activeIndents = [...pipeline.values()].filter(i => !['RECEIVED', 'REJECTED', 'CANCELLED'].includes(i.status)).reduce((s, i) => s + i.count, 0);
    // "Currently issued" = items physically in a user's hands right now. That
    // includes RETURN_REQUESTED (a return was raised but inventory hasn't taken
    // it back yet — still with the user), matching the History page's identically
    // labelled "Currently Issued" filter. Excludes RETURNED (back on the shelf).
    const currentlyIssued = getReqCount('IN_USE') + getReqCount('OVERDUE') + getReqCount('RETURN_REQUESTED');

    return {
      // Organization
      totalUsers,
      usersByRole: usersByRole.map(r => ({ role: r.role, count: r._count })),
      totalDepartments,
      totalProjects,

      // Inventory
      totalUniqueItems: inventoryAgg._count,
      totalInStock: inventoryAgg._sum.stock || 0,
      totalReceived: inventoryAgg._sum.totalReceived || 0,
      totalIssued: inventoryAgg._sum.totalIssued || 0,
      totalReturned: inventoryAgg._sum.totalReturned || 0,
      totalDisposed: inventoryAgg._sum.totalDisposed || 0,
      lowStock,
      outOfStock,
      currentlyIssued,
      overdueRequests,

      // Procurement
      activeIndents,
      pendingTechApproval,
      pendingCeoApproval,
      awaitingPayment,
      overdueDeliveries,
      totalSpendApproved: inr(indentSpendApproved),
      totalSpendReceived: inr(indentSpendReceived),
      indentPipeline: [...pipeline.values()],

      // Requests
      requestBreakdown: requestsByStatus.map(r => ({ status: r.status, count: r._count })),

      // Fixed Assets
      totalFixedAssets,
      assetsByCondition: fixedAssetsByCondition.map(a => ({ condition: a.condition, count: a._count })),

      // Activity
      recentIndentLogs,
      recentInventoryEvents,
    };
  }
}
