import { Injectable } from '@nestjs/common';
import { ComponentCategory } from '@prisma/client';
import { rollupTotals } from '../common/config/thresholds';
// Type-only: an interface has no runtime export, and under ESM a value
// import of one fails at module-link time rather than being erased.
import type { RollupLine } from '../common/config/thresholds';
import { CreateIndentItemDto } from './dto';

// `export type`, not a bare re-export: a bare one is a runtime export of
// something that does not exist at runtime, which ESM refuses to link.
export type { RollupLine };

@Injectable()
export class IndentItemsService {
  /**
   * Roll up a set of lines into one { grandTotal, currency }. Thin delegate to
   * the shared `rollupTotals` (common/config/thresholds) so the quotation +
   * vendor-allocation mirrors can reuse the exact same rule without pulling in
   * this service across module boundaries.
   */
  rollupTotals(lines: RollupLine[]): { grandTotal: number; currency: string } {
    return rollupTotals(lines);
  }

  /**
   * Prepares the map for Prisma insertion.
   */
  prepareItemsForInsertion(items: CreateIndentItemDto[]) {
    return items.map((item) => ({
      name: item.name,
      description: item.description || null,
      partNumber: item.partNumber || null,
      qty: item.qty,
      // Snapshot the qty + unit price at creation. Edits during approval/
      // quotation update qty / unitAmount but never the originals, so the
      // original requester always knows what they asked for vs what eventually
      // got quoted/bought.
      originalQty: item.qty,
      originalUnitAmount: item.unitAmount,
      unit: item.unit,
      unitAmount: item.unitAmount,
      currency: item.currency,
      // url is optional. The column is non-null, so default a missing/blank
      // value to '' (procurement can source the item without a pre-set link).
      url: item.url ?? '',
      purpose: item.purpose,
      total: item.qty * item.unitAmount,
      category: item.category || ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES,
    }));
  }
}
