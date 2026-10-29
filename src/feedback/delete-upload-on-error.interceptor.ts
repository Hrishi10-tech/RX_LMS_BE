import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, catchError, from, mergeMap, throwError } from 'rxjs';
import { deleteStoredFile } from '../storage/stored-files';

/**
 * Deletes the request's uploaded file if the request then fails.
 *
 * Multer stores the attachment BEFORE the body is validated — the
 * FileInterceptor runs first, then the ValidationPipe, then the handler. So a
 * submission with an empty or over-long message was refused with a 400 while
 * its attachment stayed in storage with no row pointing at it, and nothing
 * ever cleaned it up. Pipe and handler errors both surface through
 * `next.handle()`, so catching here covers every failure after the upload.
 *
 * Must be listed AFTER the FileInterceptor so `req.file` exists by the time
 * this runs. Leaves the global exception filter in charge of the response —
 * it only rethrows.
 */
@Injectable()
export class DeleteUploadOnErrorInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<{ file?: Express.Multer.File }>();
    return next.handle().pipe(
      catchError((err) =>
        from(deleteStoredFile(req.file?.path)).pipe(mergeMap(() => throwError(() => err))),
      ),
    );
  }
}
