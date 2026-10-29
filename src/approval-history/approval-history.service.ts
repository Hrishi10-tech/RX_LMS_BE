import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class ApprovalHistoryService {
  constructor(private prisma: PrismaClient) {}

  /**
   * Logs an action to the approval history.
   * Accepts an optional transaction client (`tx`) to be part of a larger transaction.
   */
  async logAction(
    tx: any,
    entityType: string,
    entityId: string,
    action: string,
    performedById: string | null,
    notes?: string,
  ) {
    const client = tx || this.prisma;
    return client.approvalHistory.create({
      data: {
        entityType,
        entityId,
        action,
        performedById,
        notes,
      },
    });
  }
}
