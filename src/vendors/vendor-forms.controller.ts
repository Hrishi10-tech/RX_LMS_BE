import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards, UseInterceptors, UploadedFiles, Res } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, PrismaClient } from '@prisma/client';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { Response } from 'express';
import { looksLikeDocument } from '../common/utils/upload-signature.util';
import { storedFilesEngine, sendStoredFile, deleteStoredFile, uploadedHead } from '../storage/stored-files';
import { UpdateVendorFormDto } from './dto/vendor-form.dto';

// Saved through StorageService (S3 in production) — see storage/stored-files.ts.
// The stored name is sanitised there (safeUploadFilename).
const storage = storedFilesEngine('vendor-forms');

@Controller('vendor-forms')
@UseGuards(JwtAuthGuard, RolesGuard)
export class VendorFormsController {
  constructor(private prisma: PrismaClient) {}

  /** Accepted upload extensions, paired with the signature check below. */
  private static readonly ALLOWED_EXT = new Set(['pdf', 'xlsx', 'xls']);
  private static readonly MAX_FILES = 10;

  @Post()
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  // Rate limit, matching the receipt/attachment upload endpoints. Without it
  // this route fell back to the global 600/60s ceiling, which is a lot of
  // unbounded disk writes. The limit counts requests, and one request may now
  // carry up to MAX_FILES, so the cap below is what bounds the bytes.
  @Throttle({ short: { limit: limitFor(10), ttl: 60_000 }, default: { limit: limitFor(10), ttl: 60_000 } })
  @UseInterceptors(FilesInterceptor('files', VendorFormsController.MAX_FILES, {
    storage,
    // multer/busboy default to fileSize: Infinity, files: Infinity — the 1 MB
    // json/urlencoded caps in main.ts don't apply to multipart, and there is no
    // MulterModule global. 25 MB each is the cap every sibling upload uses;
    // `files` bounds one request to MAX_FILES of them.
    limits: { fileSize: 25 * 1024 * 1024, files: VendorFormsController.MAX_FILES },
    fileFilter: (req, file, cb) => {
      // First cut only — both the MIME type and the extension are supplied by
      // the client. The real check is the magic-byte test below, once the
      // bytes are on disk.
      const ext = (file.originalname.split('.').pop() || '').toLowerCase();
      if (VendorFormsController.ALLOWED_EXT.has(ext)) cb(null, true);
      // BadRequestException, not a raw Error: Nest's multer exception transform
      // passes an HttpException straight through, so the client gets a 400 with
      // this message. A bare Error was rewrapped as a 500 for what is simply an
      // unacceptable upload.
      else cb(new BadRequestException('Only PDF and Excel (.xlsx, .xls) files are allowed.'), false);
    },
  }))
  async upload(
    @CurrentUser() user: any,
    @UploadedFiles() files: Express.Multer.File[],
    @Body('vendorCodeId') vendorCodeId?: string,
    @Body('notes') notes?: string,
  ) {
    if (!files?.length) throw new BadRequestException('Select at least one PDF or Excel file.');

    // Everything written to disk gets cleaned up on any rejection below —
    // otherwise a refused upload still costs disk, which is the cheapest
    // possible denial of service.
    const discardAll = () => {
      for (const f of files) void deleteStoredFile(f.path);
    };

    if (!vendorCodeId) { discardAll(); throw new BadRequestException('A vendor is required.'); }
    const vendor = await this.prisma.vendorCode.findUnique({
      where: { id: vendorCodeId }, select: { id: true },
    });
    // Checked before writing rows, not after: a FK violation surfaces as a 500
    // and leaves the files orphaned on disk.
    if (!vendor) { discardAll(); throw new NotFoundException('That vendor no longer exists.'); }

    // Validate every file before creating any row. A mixed batch that half
    // succeeded would leave the uploader guessing which half.
    for (const file of files) {
      const head = uploadedHead(file, 8);
      if (!looksLikeDocument(head)) {
        discardAll();
        throw new BadRequestException(`"${file.originalname}" is not a real PDF or Excel file.`);
      }
    }

    const label = notes?.trim() || null;
    await this.prisma.vendorForm.createMany({
      data: files.map((file) => ({
        fileName: file.originalname,
        filePath: file.path,
        fileSize: file.size,
        uploadedById: user.id,
        vendorCodeId,
        // One label typed once applies to the whole batch — asking for a name
        // per file when someone drags in six of them is worse than no names.
        notes: label,
      })),
    });
    return { message: `${files.length} file${files.length === 1 ? '' : 's'} uploaded`, count: files.length };
  }

  // Returns an { items, total } envelope so the table can paginate (take/skip)
  // server-side. Default take is generous (100) so any non-paginating caller
  // still gets a full-enough batch; the table passes take=10.
  @Get()
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  async findAll(
    @Query('take') take?: string,
    @Query('skip') skip?: string,
    @Query('search') search?: string,
    @Query('vendorCodeId') vendorCodeId?: string,
    @Query('unfiled') unfiled?: string,
  ) {
    const where: any = {};
    // The slip asks for one vendor. `unfiled` asks for the documents that
    // predate the per-vendor move and still have no owner — without it they
    // would be unreachable now that the flat page is gone.
    if (vendorCodeId) where.vendorCodeId = vendorCodeId;
    else if (unfiled === 'true') where.vendorCodeId = null;
    const s = search?.trim();
    if (s) {
      where.OR = [
        { fileName: { contains: s, mode: 'insensitive' } },
        { notes: { contains: s, mode: 'insensitive' } },
        { uploadedBy: { name: { contains: s, mode: 'insensitive' } } },
      ];
    }
    const takeN = Math.min(parseInt(take || '100', 10), 200);
    const skipN = parseInt(skip || '0', 10);
    const [items, total] = await this.prisma.$transaction([
      // `select` (not `include`): the forms table reads only the fields below
      // plus uploadedBy.name. `filePath` (a server disk path consumed solely by
      // the download route via findUnique) and the `uploadedById` FK scalar are
      // unread by the client — dropped (filePath also avoids leaking the path).
      this.prisma.vendorForm.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          fileName: true,
          fileSize: true,
          notes: true,
          createdAt: true,
          uploadedBy: { select: { name: true } },
        },
        take: takeN,
        skip: skipN,
      }),
      this.prisma.vendorForm.count({ where }),
    ]);
    return { items, total };
  }

  @Get(':id/download')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN, UserRole.FINANCE)
  async download(@Param('id') id: string, @Res() res: Response) {
    const form = await this.prisma.vendorForm.findUnique({ where: { id } });
    if (!form) throw new NotFoundException('File not found');
    // The DB row can outlive the file on disk (manual cleanup, restore from a
    // backup taken without ./uploads, volume swap). Streaming a missing path
    // surfaced as an unhandled ENOENT → 500; a vanished file is a clean 404.
    // Same guard the database-manager download uses. The callback swallows a
    // late stream error (client abort) so it can't crash the @Res() handler.
    await sendStoredFile(res, form.filePath, form.fileName);
  }

  /** Rename a document. The file is untouched; only its label changes. */
  @Patch(':id')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  async rename(@Param('id') id: string, @Body() dto: UpdateVendorFormDto) {
    const form = await this.prisma.vendorForm.findUnique({ where: { id }, select: { id: true } });
    // Checked first so a missing document is a 404 rather than Prisma's
    // P2025 surfacing as a 500.
    if (!form) throw new NotFoundException('File not found');
    return this.prisma.vendorForm.update({
      where: { id },
      data: { notes: dto.notes ?? null },
      select: { id: true, fileName: true, notes: true },
    });
  }

  @Delete(':id')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  async remove(@CurrentUser() user: any, @Param('id') id: string) {
    const form = await this.prisma.vendorForm.findUnique({ where: { id } });
    if (!form) throw new NotFoundException('File not found');
    await deleteStoredFile(form.filePath);
    await this.prisma.vendorForm.delete({ where: { id } });
    return { message: 'Deleted' };
  }
}
