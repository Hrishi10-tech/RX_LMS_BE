import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { AppError } from '../errors';
import type { ErrorLogService } from '../../errors-log/error-log.service';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  /**
   * Optional on purpose. The filter is constructed in main.ts before the
   * Nest container is available, and a logger that cannot be built must not
   * stop the app handling errors — it just means they go to stdout as before.
   */
  constructor(private readonly errorLog?: ErrorLogService) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    if (exception instanceof AppError) {
      response.status(exception.statusCode).json({
        statusCode: exception.statusCode,
        message: exception.message,
        code: exception.code,
        data: null,
      });
      return;
    }

    // Throttler — user-facing message ("Try again in a moment") instead
    // of the framework's technical "ThrottlerException: Too Many Requests".
    // ThrottlerException IS an HttpException so the branch below would
    // also handle it, but the message gets cleaner output this way.
    if (exception instanceof ThrottlerException) {
      response.status(HttpStatus.TOO_MANY_REQUESTS).json({
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: 'Too many requests — please slow down and try again in a moment.',
        data: null,
      });
      return;
    }

    // Multer file-upload errors — by default these bubble as bare Error
    // instances with `code` strings like 'LIMIT_FILE_SIZE'. Map them to
    // proper HTTP statuses so the user sees "File too large (max 25 MB)"
    // instead of a 500 Internal Server Error.
    if (exception && typeof exception === 'object' && (exception as any).name === 'MulterError') {
      const err = exception as any;
      const codeMap: Record<string, { status: number; msg: string }> = {
        LIMIT_FILE_SIZE:       { status: 413, msg: 'File too large. Check the upload size limit.' },
        LIMIT_FILE_COUNT:      { status: 413, msg: 'Too many files — upload one at a time.' },
        LIMIT_FIELD_COUNT:     { status: 400, msg: 'Form has too many fields.' },
        LIMIT_FIELD_KEY:       { status: 400, msg: 'Form field name too long.' },
        LIMIT_FIELD_VALUE:     { status: 400, msg: 'Form field value too long.' },
        LIMIT_UNEXPECTED_FILE: { status: 400, msg: 'Unexpected file field — server didn\'t expect this upload.' },
        LIMIT_PART_COUNT:      { status: 400, msg: 'Too many parts in the multipart form.' },
      };
      const mapped = codeMap[err.code] || { status: 400, msg: err.message || 'Upload failed.' };
      response.status(mapped.status).json({
        statusCode: mapped.status,
        message: mapped.msg,
        data: null,
      });
      return;
    }

    // File-filter rejection (e.g. wrong MIME type) — multer wraps the
    // custom filter's Error into a regular Error with the original message
    // preserved. Detect by the literal "Receipt must be a PDF or image"
    // pattern OR a generic upload-related message, return 400.
    if (
      exception instanceof Error &&
      /must be a PDF or image|file ?type|mime ?type/i.test(exception.message)
    ) {
      response.status(400).json({
        statusCode: 400,
        message: exception.message,
        data: null,
      });
      return;
    }

    // Express body-parser PayloadTooLargeError — surfaces when a request
    // body exceeds the json/urlencoded limit set in main.ts (1 MB).
    // The error has `.status: 413` and `.type: 'entity.too.large'` but
    // is NOT a NestJS HttpException, so without this case it falls
    // through to the catch-all 500 below. Confirmed live: a 5 MB chat
    // message returned 500 instead of 413.
    if (
      exception &&
      typeof exception === 'object' &&
      ((exception as any).type === 'entity.too.large' ||
        (exception as any).name === 'PayloadTooLargeError')
    ) {
      response.status(413).json({
        statusCode: 413,
        message: 'Request body is too large. Reduce the payload size and try again.',
        data: null,
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const exceptionResponse: any = exception.getResponse();

      let message = exceptionResponse?.message;
      if (Array.isArray(message)) {
        message = message.join(', ');
      }

      // Two fields pass through, and ONLY when the thrower set them
      // deliberately: `code`, so a client can branch on which error this is
      // without string-matching the prose, and `details`, for the data that
      // branch needs. Everything else is still flattened away — the default
      // has to stay "say nothing extra", or internals leak through every
      // exception in the app.
      //
      // Added for MANAGER_APPROVAL_PENDING, where the UI has to tell an
      // "approve anyway?" question apart from a genuine failure and name the
      // manager being bypassed. A red toast would have been the wrong
      // response to a question.
      const code = typeof exceptionResponse?.code === 'string' ? exceptionResponse.code : undefined;
      const details = exceptionResponse?.details ?? null;

      response.status(status).json({
        statusCode: status,
        message: message || exception.message,
        ...(code ? { code } : {}),
        data: details,
      });
      return;
    }

    // An unhandled exception is the one case worth telling somebody about.
    // Everything above here is a deliberate, understood response; this is the
    // app surprising itself, and until now it reached only stdout — which, on
    // a hosted box, nobody reads.
    console.error(exception);
    const err = exception as { message?: string; stack?: string } | null;
    void this.errorLog?.record({
      source: 'server',
      message: err?.message || String(exception),
      detail: err?.stack,
      path: request?.originalUrl?.split('?')[0],
      status: 500,
      // `user` is attached by the JWT guard; absent on anonymous routes.
      userId: (request as unknown as { user?: { id?: string } })?.user?.id ?? null,
      userAgent: request?.headers?.['user-agent'],
    });
    response.status(500).json({
      statusCode: 500,
      message: 'Internal server error',
      data: null,
    });
  }
}
