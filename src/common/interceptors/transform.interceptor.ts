import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

export interface Response<T> {
  // No `statusCode` here: it only duplicated the HTTP status line (which the
  // client already has on every response) and no consumer ever read it off the
  // body. `message` stays — it passes through controller-supplied success
  // messages (e.g. DB-restore toast) and falls back to 'Success'.
  message: string;
  data: T;
}

/**
 * Recursively converts any Prisma.Decimal instance to a number so JSON.stringify
 * returns numbers (the frontend contract) rather than strings.
 * Decimal(14,2) tops out around 10^12 — well within JS number precision.
 */
function convertDecimals(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Prisma.Decimal) return value.toNumber();
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(convertDecimals);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = convertDecimals(v);
    }
    return out;
  }
  return value;
}

@Injectable()
export class TransformInterceptor<T> implements NestInterceptor<T, Response<T>> {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<Response<T>> {
    return next.handle().pipe(
      map(data => ({
        message: data?.message || 'Success',
        data: convertDecimals(data?.data ?? data) as T,
      })),
    );
  }
}
