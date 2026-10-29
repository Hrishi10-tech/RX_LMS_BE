import { AssetCategory, DepreciationMethod } from '@prisma/client';

/**
 * The per-category depreciation defaults every asset inherits at creation.
 *
 * Useful lives come from the Indian Companies Act 2013, Schedule II; salvage
 * is Schedule II's standard 5% residual. These were previously inlined in
 * `prisma/seed.ts` only — so any database that was migrated rather than
 * seeded (which is every deployed one, since `migrate deploy` does not run
 * the seed) ended up with an EMPTY `CategoryDepreciationDefault` table. With
 * no row for a category, `getDefaultsPayloadForCategory` returns `{}`, the
 * asset is created with no `usefulLifeMonths` / `depreciationMethod` /
 * `depreciationStartDate`, and `postPeriod` skips it as ineligible forever.
 * The result: depreciation silently never ran for anything.
 *
 * Living here means the seed and the runtime bootstrap
 * (`DepreciationService.ensureCategoryDefaults`) read ONE list, so the two
 * can't drift apart.
 *
 * Finance can override any of these from the UI at any time
 * (`PUT /depreciation/category-defaults/:category`); the bootstrap only ever creates
 * rows that are missing and never overwrites an existing one, so an override
 * survives every restart.
 */
export const CATEGORY_DEPRECIATION_DEFAULTS: Array<{
  category: AssetCategory;
  usefulLifeMonths: number;
  salvageValuePercent: number;
  depreciationMethod: DepreciationMethod;
  legalReference: string;
}> = [
  {
    category: AssetCategory.COMPUTERS_IT,
    usefulLifeMonths: 36,
    salvageValuePercent: 5,
    depreciationMethod: DepreciationMethod.WRITTEN_DOWN_VALUE,
    legalReference: 'Companies Act 2013, Sch II — Servers & Networks: 3 years',
  },
  {
    category: AssetCategory.TOOLS_SMALL_INSTRUMENTS,
    usefulLifeMonths: 60,
    salvageValuePercent: 5,
    depreciationMethod: DepreciationMethod.STRAIGHT_LINE,
    legalReference: 'Companies Act 2013, Sch II — General plant: 15 years (5y for small tools)',
  },
  {
    category: AssetCategory.RND_EQUIPMENT,
    usefulLifeMonths: 120,
    salvageValuePercent: 5,
    depreciationMethod: DepreciationMethod.STRAIGHT_LINE,
    legalReference: 'Companies Act 2013, Sch II — Lab equipment: 10 years',
  },
  {
    category: AssetCategory.MACHINERIES,
    usefulLifeMonths: 180,
    salvageValuePercent: 5,
    depreciationMethod: DepreciationMethod.WRITTEN_DOWN_VALUE,
    legalReference: 'Companies Act 2013, Sch II — General plant & machinery: 15 years',
  },
  {
    category: AssetCategory.FURNITURE_FIXTURES,
    usefulLifeMonths: 120,
    salvageValuePercent: 5,
    depreciationMethod: DepreciationMethod.STRAIGHT_LINE,
    legalReference: 'Companies Act 2013, Sch II — Furniture & fittings: 10 years',
  },
  {
    category: AssetCategory.SAFETY_EQUIPMENT,
    usefulLifeMonths: 60,
    salvageValuePercent: 5,
    depreciationMethod: DepreciationMethod.STRAIGHT_LINE,
    legalReference: 'Companies Act 2013 — Safety gear: 5 years (industry standard)',
  },
  // INVENTORY_COMPONENTS is the residual catch-all and intentionally
  // non-depreciating: it's consumables capitalised as assets. Finance can
  // switch an individual asset to a real method if one genuinely needs it.
  {
    category: AssetCategory.INVENTORY_COMPONENTS,
    usefulLifeMonths: 1,
    salvageValuePercent: 0,
    depreciationMethod: DepreciationMethod.NONE,
    legalReference: 'Internal — consumables treated as non-depreciating',
  },
];
