import { deleteStoredFile } from '../storage/stored-files';
import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards, NotFoundException } from '@nestjs/common';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, PrismaClient } from '@prisma/client';
import { CreateVendorCodeDto, UpdateVendorCodeDto } from './dto/vendor-code.dto';
import { distinctFilterValues } from './filter-options.util';

@Controller('vendor-codes')
@UseGuards(JwtAuthGuard, RolesGuard)
export class VendorCodesController {
  constructor(private prisma: PrismaClient) {}

  /**
   * Auto-generates vendor code: RX/RPV/{L}{NNN} for product, RX/RSV/{L}{NNN} for service
   * L = first letter of vendor name, NNN = sequential number for that letter
   */
  private async generateVendorCode(vendorName: string, section: string): Promise<string> {
    const prefix = section === 'service' ? 'RX/RSV/' : 'RX/RPV/';
    // .trim() first: a space is truthy, so charAt(0) on " Foo" would yield a
    // space-letter code like "RX/RPV/ 001". The DTO already rejects blank
    // names; this is belt-and-suspenders for any other caller.
    const letter = (vendorName.trim().charAt(0) || 'A').toUpperCase();

    // Find highest existing number for this prefix+letter
    const existing = await this.prisma.vendorCode.findMany({
      where: { vendorCode: { startsWith: `${prefix}${letter}` } },
      select: { vendorCode: true },
      orderBy: { vendorCode: 'desc' },
    });

    let nextNum = 1;
    if (existing.length > 0) {
      // Extract the number from the last code
      for (const v of existing) {
        const match = v.vendorCode.match(new RegExp(`^${prefix.replace(/\//g, '\\/')}${letter}(\\d+)$`));
        if (match) {
          const num = parseInt(match[1], 10);
          if (num >= nextNum) nextNum = num + 1;
        }
      }
    }

    return `${prefix}${letter}${String(nextNum).padStart(3, '0')}`;
  }

  // { items, total } envelope for server-side pagination of the vendor table.
  // Default take is high (500) so the indents-page vendor dropdown — which
  // doesn't paginate — still receives the full list when it omits take. The
  // table passes take=10. section/vendorType/location are server-side filters
  // so they narrow the whole dataset, not just the current page.
  // Vendor codes carry contact details (email, phone, contact person) — not
  // org-wide-public data. Restrict reads to the roles that actually work with
  // vendors: procurement/inventory/finance operate the pipeline, admins audit
  // it. (Writes below are already PROCUREMENT/SUPER_ADMIN only.)
  @Get()
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.FINANCE)
  async findAll(
    @Query('category') category?: string,
    @Query('section') section?: string,
    @Query('vendorType') vendorType?: string,
    @Query('location') location?: string,
    @Query('search') search?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    const where: any = {};
    if (category) where.category = category;
    if (section) where.section = section;
    if (vendorType) where.vendorType = vendorType;
    if (location) where.location = location;
    const s = search?.trim();
    if (s) {
      where.OR = [
        { vendorCode: { contains: s, mode: 'insensitive' } },
        { vendorName: { contains: s, mode: 'insensitive' } },
        { productDealt: { contains: s, mode: 'insensitive' } },
        { contactPerson: { contains: s, mode: 'insensitive' } },
      ];
    }
    const takeN = Math.min(parseInt(take || '500', 10), 1000);
    const skipN = parseInt(skip || '0', 10);
    const [items, total] = await this.prisma.$transaction([
      // `select` (not the full row): the vendor table and the indents-page
      // vendor dropdown read only the fields below. createdAt/updatedAt are
      // unread and stay dropped.
      //
      // `category` USED to be dropped here on the grounds that it was only a
      // tab filter applied via `where` and never rendered off a row. That
      // stopped being true when the table gained a Category column: the cell
      // read an absent field, fell back to its default and displayed
      // "Domestic" for vendors the database had as INTERNATIONAL.
      this.prisma.vendorCode.findMany({
        where,
        orderBy: { vendorCode: 'asc' },
        take: takeN,
        skip: skipN,
        select: {
          id: true,
          vendorCode: true,
          vendorName: true,
          productDealt: true,
          vendorType: true,
          location: true,
          email: true,
          contactNo: true,
          contactPerson: true,
          section: true,
          category: true,
          responsive: true,
          // How many documents are filed against this vendor. A count, not the
          // documents themselves: the View column only needs to say whether
          // there is anything to open, and pulling every row's file list into
          // the table would be the n+1 the slip exists to avoid.
          _count: { select: { forms: true } },
        },
      }),
      this.prisma.vendorCode.count({ where }),
    ]);
    return { items, total };
  }

  /**
   * Every vendor type and location in the list, for the table's column
   * filters. The page used to build those dropdowns from the 10 rows it had
   * on screen, so a type or location used only on another page could not be
   * filtered for at all. Same roles as the list itself.
   */
  @Get('filter-options')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.FINANCE)
  async filterOptions() {
    const [types, locations] = await Promise.all([
      this.prisma.vendorCode.findMany({ distinct: ['vendorType'], select: { vendorType: true } }),
      this.prisma.vendorCode.findMany({ distinct: ['location'], select: { location: true } }),
    ]);
    return {
      vendorTypes: distinctFilterValues(types.map((t) => t.vendorType)),
      locations: distinctFilterValues(locations.map((l) => l.location)),
    };
  }

  /**
   * Every vendor name this organisation has actually used, for the suggestion
   * list on the indent's vendor field.
   *
   * That field already had a datalist, fed only from VendorCode — which held
   * two rows while twenty-two distinct names had been typed on indents, not
   * one of them in the list. So the control looked like a picker and behaved
   * like free text, and that is where "Bilnkit" comes from: nothing offered
   * "Blinkit" while it was being typed.
   *
   * Names come from the code list AND from what has been used on allocations
   * and orders, so the suggestions are useful from the first day rather than
   * only after somebody has curated a list.
   *
   * Deduplicated case-insensitively, because "Amazon" and "amazon" are one
   * vendor and offering both would make the control part of the problem. The
   * spelling kept is the code list's where there is one — that is the curated
   * answer — otherwise the most frequently used.
   */
  @Get('known-names')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.FINANCE)
  async knownNames() {
    const [codes, allocations, orders] = await Promise.all([
      this.prisma.vendorCode.findMany({ select: { vendorName: true } }),
      this.prisma.vendorAllocation.groupBy({ by: ['vendorName'], _count: { vendorName: true } }),
      this.prisma.vendorOrder.groupBy({ by: ['vendorName'], _count: { vendorName: true } }),
    ]);

    // key = lower-cased name -> the spelling to show, how often it is used,
    // and whether it is already curated in the code list.
    const byKey = new Map<string, { name: string; uses: number; inList: boolean }>();
    const add = (raw: string | null | undefined, uses: number, inList: boolean) => {
      const name = (raw ?? '').trim();
      if (!name) return;
      const key = name.toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { name, uses, inList });
        return;
      }
      existing.uses += uses;
      existing.inList = existing.inList || inList;
      // The code list's spelling wins outright; otherwise the commonest one.
      if (inList || (!existing.inList && uses > 0 && uses >= existing.uses)) existing.name = name;
    };

    for (const c of codes) add(c.vendorName, 0, true);
    for (const a of allocations) add(a.vendorName, a._count.vendorName, false);
    for (const o of orders) add(o.vendorName, o._count.vendorName, false);

    const names = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
    return { names };
  }

  @Post()
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  async create(@CurrentUser() user: any, @Body() body: CreateVendorCodeDto) {
    // Auto-generate vendor code from vendor name + section. We trust the DTO
    // to have validated `vendorName` is non-empty — no more "Unknown" fallback.
    const vendorCode = await this.generateVendorCode(body.vendorName, body.section || 'product');

    const vendor = await this.prisma.vendorCode.create({
      data: { ...body, vendorCode },
    });

    await this.prisma.vendorEditHistory.create({
      data: { vendorCodeId: vendor.id, field: '_created', oldValue: null, newValue: vendorCode, editedById: user.id },
    });

    return vendor;
  }

  @Patch(':id')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  async update(@CurrentUser() user: any, @Param('id') id: string, @Body() body: UpdateVendorCodeDto) {
    const existing = await this.prisma.vendorCode.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Vendor not found');

    // DTO is already whitelisted — no need to strip id/createdAt/updatedAt
    // (they'd be rejected by class-validator). But keep the defensive sanitation
    // in case the global ValidationPipe isn't configured with `whitelist: true`.
    const { ...data } = body;

    for (const [field, newValue] of Object.entries(data)) {
      if (newValue === undefined) continue;
      const oldValue = (existing as any)[field];
      if (oldValue !== newValue) {
        await this.prisma.vendorEditHistory.create({
          data: { vendorCodeId: id, field, oldValue: String(oldValue ?? ''), newValue: String(newValue ?? ''), editedById: user.id },
        });
      }
    }

    return this.prisma.vendorCode.update({ where: { id }, data });
  }

  @Delete(':id')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  async remove(@CurrentUser() user: any, @Param('id') id: string) {
    const vendor = await this.prisma.vendorCode.findUnique({ where: { id } });
    if (vendor) {
      await this.prisma.vendorEditHistory.create({
        data: { vendorCodeId: id, field: '_deleted', oldValue: vendor.vendorCode, newValue: null, editedById: user.id },
      });
    }
    // The vendorCodeId FK cascades, so the document ROWS go with the vendor —
    // but nothing would unlink the files they point at, and an orphaned blob
    // is invisible and permanent. Collect the paths first, delete the vendor,
    // then unlink: a failed delete must not leave rows pointing at files that
    // are already gone.
    const docs = await this.prisma.vendorForm.findMany({
      where: { vendorCodeId: id },
      select: { filePath: true },
    });
    await this.prisma.vendorCode.delete({ where: { id } });
    for (const d of docs) {
      await deleteStoredFile(d.filePath);
    }
    return { message: 'Deleted' };
  }

  @Get('edit-history')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  async getEditHistory(@Query('take') take?: string) {
    return this.prisma.vendorEditHistory.findMany({
      orderBy: { createdAt: 'desc' },
      take: Math.min(parseInt(take || '50', 10), 200),
      include: { editedBy: { select: { name: true } } },
    });
  }
}
