import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query,
  UseGuards, UseInterceptors, UploadedFile, Res, NotFoundException, BadRequestException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { FeedbackStatus, UserRole } from '@prisma/client';
import { FeedbackService } from './feedback.service';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { CreateFeedbackDto, UpdateFeedbackStatusDto } from './dto';
import { looksLikeImageOrVideo, IMAGE_VIDEO_HEAD_BYTES } from '../common/utils/upload-signature.util';
import { storedFilesEngine, sendStoredFile, deleteStoredFile, uploadedHead } from '../storage/stored-files';
import { parseEnumParam } from '../common/utils/enum-param.util';
import { DeleteUploadOnErrorInterceptor } from './delete-upload-on-error.interceptor';

// Feedback attachments (image or video) — stored under ./uploads/feedback/.
// `safeUploadFilename` strips path-traversal / null-byte / reserved-name
// payloads before the file ever touches the FS.
// Saved through StorageService (S3 in production) — see storage/stored-files.ts.
const feedbackAttachmentStorage = storedFilesEngine('feedback');

@Controller('feedback')
@UseGuards(JwtAuthGuard, RolesGuard)
export class FeedbackController {
  constructor(private readonly feedback: FeedbackService) {}

  /**
   * Submit feedback. Any authenticated role can post.
   * Optional `attachment` field accepts a single image or video.
   */
  // Tight throttle: feedback writes a file to disk per submission and is
  // open to every authenticated role. 5 per minute is plenty for genuine
  // bug reports but cuts off a spray attack from a compromised account.
  @Throttle({ short: { limit: limitFor(5), ttl: 60_000 }, default: { limit: limitFor(5), ttl: 60_000 } })
  @Post()
  @UseInterceptors(FileInterceptor('attachment', {
    storage: feedbackAttachmentStorage,
    fileFilter: (req, file, cb) => {
      // Two layers of defence:
      //  1) MIME prefix (client-supplied, easy to spoof but cheap first cut)
      //  2) Extension allow-list (also client-controlled but at least bounds
      //     what the file LOOKS like in storage + on download). Magic-byte
      //     verification happens AFTER the file lands on disk (below) so we
      //     can read the actual bytes — multer doesn't expose the buffer here.
      // SVG is an image/* type but it is XML that can carry script, so it is
      // refused by name rather than left to the extension list.
      const mimeOk = (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/'))
        && file.mimetype !== 'image/svg+xml';
      const ext = (file.originalname.split('.').pop() || '').toLowerCase();
      const ALLOWED = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'mp4', 'mov', 'webm', 'mkv']);
      if (mimeOk && ALLOWED.has(ext)) cb(null, true);
      else cb(new BadRequestException('Attachment must be an image or video (png/jpg/gif/webp/mp4/mov/webm).'), false);
    },
    limits: { fileSize: 25 * 1024 * 1024, files: 1 }, // 25 MB, exactly one file
  }), DeleteUploadOnErrorInterceptor)
  async create(
    @CurrentUser() user: any,
    @Body() dto: CreateFeedbackDto,
    @UploadedFile() attachment?: Express.Multer.File,
  ) {
    // Magic-byte verification: the MIME header is client-supplied and
    // spoofable. Read the first bytes of the saved file and check
    // against known image/video signatures. If the signature doesn't
    // match, delete the file and refuse the submission — much harder
    // for an attacker to upload a disguised executable.
    if (attachment) {
      const head = uploadedHead(attachment, IMAGE_VIDEO_HEAD_BYTES);
      if (!looksLikeImageOrVideo(head)) {
        await deleteStoredFile(attachment.path);
        throw new BadRequestException('Attachment does not look like a real image or video.');
      }
    }
    return this.feedback.create(
      user,
      dto,
      attachment ? { path: attachment.path, mime: attachment.mimetype } : undefined,
    );
  }

  /**
   * Super-admin inbox.
   */
  @Get()
  @Roles(UserRole.SUPER_ADMIN)
  findAll(@Query('status') status?: string) {
    // The type annotation was a compile-time cast only: `?status=bogus` went
    // straight into the Prisma where-clause and came back as a 500.
    return this.feedback.findAll({ status: parseEnumParam(status, FeedbackStatus, 'status') });
  }

  @Get(':id')
  @Roles(UserRole.SUPER_ADMIN)
  findOne(@Param('id') id: string) {
    return this.feedback.findOne(id);
  }

  /**
   * Stream the attachment back to the super-admin viewer. Auth-gated to
   * keep submissions private — only the super-admin can see what other
   * users uploaded.
   */
  @Get(':id/attachment')
  @Roles(UserRole.SUPER_ADMIN)
  async downloadAttachment(@Param('id') id: string, @Res() res: Response) {
    const row = await this.feedback.findOne(id);
    if (!row.attachmentPath) throw new NotFoundException('No attachment on this feedback');
    // No res.type() here: sendStoredFile sets the type from the stored file
    // once it exists. Set up front, it also labelled a 404 "image/png", so the
    // browser could not read the "file is no longer stored" message.
    // Inline (no download name) so images/videos render in the browser
    // instead of triggering a "Save As" prompt.
    await sendStoredFile(res, row.attachmentPath);
  }

  @Patch(':id/status')
  @Roles(UserRole.SUPER_ADMIN)
  updateStatus(@Param('id') id: string, @Body() dto: UpdateFeedbackStatusDto) {
    return this.feedback.updateStatus(id, dto.status);
  }

  @Delete(':id')
  @Roles(UserRole.SUPER_ADMIN)
  async remove(@Param('id') id: string) {
    const res = await this.feedback.remove(id);
    // Best-effort cleanup of the attachment file. Don't fail the request
    // if the file's already gone — the DB row is what matters.
    await deleteStoredFile(res.attachmentPath);
    return { ok: true };
  }
}
