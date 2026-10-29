import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';
import { SOFT_DELETE_MODELS } from './soft-delete-models';
import { withStableOrder } from './stable-order';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    // Every paged list gets a unique last sort key — see stable-order.ts.
    this.$use(async (params, next) => {
      if (params.action === 'findMany') params.args = withStableOrder(params.model, params.args);
      return next(params);
    });

    this.$use(async (params, next) => {
      if (!params.model || !SOFT_DELETE_MODELS.has(params.model as Prisma.ModelName)) {
        return next(params);
      }

      // Convert hard-deletes into soft-deletes
      if (params.action === 'delete') {
        params.action = 'update';
        params.args = {
          ...params.args,
          data: { deletedAt: new Date() },
        };
      } else if (params.action === 'deleteMany') {
        params.action = 'updateMany';
        params.args = {
          ...params.args,
          data: { ...(params.args?.data ?? {}), deletedAt: new Date() },
        };
      }

      // Auto-filter out soft-deleted rows on reads/updates.
      // Callers that need to access deleted rows can pass `deletedAt: { not: null }`
      // or `deletedAt: undefined` explicitly to bypass — we only inject the filter
      // when the caller hasn't already specified one for that field.
      if (
        params.action === 'findUnique' ||
        params.action === 'findUniqueOrThrow' ||
        params.action === 'findFirst' ||
        params.action === 'findFirstOrThrow' ||
        params.action === 'findMany' ||
        params.action === 'count' ||
        params.action === 'aggregate' ||
        params.action === 'groupBy' ||
        params.action === 'updateMany'
      ) {
        params.args = params.args ?? {};
        const where = params.args.where ?? {};
        if (!('deletedAt' in where)) {
          // findUnique/findUniqueOrThrow only allow unique fields in where, so we
          // must downgrade to findFirst when we want to add a non-unique filter.
          if (params.action === 'findUnique') {
            params.action = 'findFirst';
          } else if (params.action === 'findUniqueOrThrow') {
            params.action = 'findFirstOrThrow';
          }
          params.args.where = { ...where, deletedAt: null };
        }
      }

      return next(params);
    });

    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
