import {
    Controller,
    Get,
    Param,
    Query,
    Res,
    NotFoundException,
    BadRequestException,
    HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { verifyReadSignature } from './signed-url';
import { sendStoredFile } from './stored-files';
import { Public } from '../common/decorators';

/**
 * Serves stored files: `/api/storage/serve/<key>?sig=<jwt>` streams the file,
 * gated on a short-lived signature.
 *
 * Both stores go through here. In S3 mode the file is read from the bucket and
 * streamed by the app — presigned bucket URLs would be blocked by the CSP
 * (img/media-src 'self'), so links never point at the bucket directly.
 */
@Controller('storage')
export class StorageController {

    @Public() // the signed URL IS the credential — assertSafeKey + an HS256 key-bound JWT
    // Named wildcard, not a bare `*`. Express 5 (which NestJS 11 moved to)
    // dropped anonymous wildcards along with path-to-regexp v8 — a bare `*`
    // is a startup error there, not a route. The name is what the segment
    // lands under, which is why the handler reads params['path'].
    @Get('serve/*path')
    async serve(
        @Param() params: Record<string, string | string[]>,
        @Query('sig') sig: string,
        @Res() res: Response,
    ) {
        if (!sig) {
            throw new BadRequestException('Missing storage signature (sig query parameter).');
        }
        // Express 4 put an anonymous wildcard under params['0']; Express 5
        // names it, so it arrives as params['path']. Both are read so this
        // does not depend on which one is underneath.
        // Express 5 / path-to-regexp v8 hands a `*path` wildcard over as an
        // ARRAY of segments ("a/b.png" → ['a', 'b.png']). Used as-is it never
        // equalled the signed key, so every link answered 403 and asset photos
        // could not be shown.
        const raw: unknown = (params as any)['path'] ?? (params as any)['0'];
        const key = Array.isArray(raw) ? raw.join('/') : (raw as string);
        if (!key) {
            throw new NotFoundException('Missing storage key.');
        }

        let verifiedKey: string;
        try {
            verifiedKey = verifyReadSignature(key, sig);
        } catch (err: any) {
            // Signature failure is a 403 — the URL is known but unauthorized
            // (expired or tampered). 404 would be misleading and let attackers
            // probe for valid keys.
            res.status(HttpStatus.FORBIDDEN).json({
                statusCode: HttpStatus.FORBIDDEN,
                message: err?.message || 'Invalid storage signature',
            });
            return;
        }
        // From disk or S3, whichever is configured; 404 if the file is gone.
        await sendStoredFile(res, verifiedKey);
    }
}
