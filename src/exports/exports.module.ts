import { Global, Module } from '@nestjs/common';
import { ExportsService } from './exports.service';

/**
 * Global module so both IndentsModule and RequestsModule can inject
 * ExportsService without each having to import this module. The
 * Indents and Requests controllers expose the actual /export endpoints
 * (auth + role guards already configured there) — this module just
 * provides the engine.
 *
 * NOTE: we deliberately do NOT provide `PrismaClient` here. ExportsService
 * injects the `PrismaClient` token, which the @Global() PrismaModule aliases
 * to PrismaService (`useExisting`) — the instance carrying the soft-delete
 * `$use` middleware. Re-providing `PrismaClient` locally would shadow that
 * alias with a raw, middleware-less client, leaking soft-deleted rows into
 * audit exports. Leave this list as just the service.
 */
@Global()
@Module({
  providers: [ExportsService],
  exports: [ExportsService],
})
export class ExportsModule {}
