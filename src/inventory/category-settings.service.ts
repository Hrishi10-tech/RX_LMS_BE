import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaClient, ComponentCategory } from '@prisma/client';

// Sensible defaults — high-value / regulated categories require tech approval,
// routine consumables do not. Editable from the inventory Table Settings UI.
const DEFAULT_NEEDS_APPROVAL: Record<ComponentCategory, boolean> = {
  ELECTRONIC_PASSIVE: false,
  ELECTRONIC_ACTIVE: true,
  ELECTRONICS_GENERAL_ACCESSORIES: false,
  ELECTRONICS_TOOLS: true,
  MECHANICAL_TOOLS: true,
  MECHANICAL_3D_PRINTING: true,
  PCB_STENCILS: true,
  PACKING_MATERIALS: false,
  SAFETY_WEARABLE: false,
  STATIONARY_OFFICE: false,
  CLEANING_ITEMS: false,
};

@Injectable()
export class CategorySettingsService {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Returns every ComponentCategory with its needsApproval flag, creating rows
   * with sensible defaults on first read so the list is never empty.
   */
  async listAll() {
    const existing = await this.prisma.categorySetting.findMany();
    const existingMap = new Map(existing.map(e => [e.category as string, e.needsApproval]));

    const allCategories = Object.values(ComponentCategory);
    const missing = allCategories.filter(c => !existingMap.has(c as string));
    if (missing.length > 0) {
      await this.prisma.categorySetting.createMany({
        data: missing.map(category => ({
          category: category as ComponentCategory,
          needsApproval: DEFAULT_NEEDS_APPROVAL[category as ComponentCategory] ?? false,
        })),
        skipDuplicates: true,
      });
    }

    return this.prisma.categorySetting.findMany({ orderBy: { category: 'asc' } });
  }

  async setNeedsApproval(category: string, needsApproval: boolean) {
    if (!(category in ComponentCategory)) {
      throw new BadRequestException(`Unknown category: ${category}`);
    }
    return this.prisma.categorySetting.upsert({
      where: { category: category as ComponentCategory },
      update: { needsApproval },
      create: { category: category as ComponentCategory, needsApproval },
    });
  }
}
