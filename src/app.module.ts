import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ViewOnlyInterceptor } from './common/interceptors';
import { JwtAuthGuard } from './common/guards';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { PrismaModule } from './prisma/prisma.module';
import { HealthModule } from './health';
import { ErrorLogModule } from './errors-log';
import { AuthModule } from './auth';
import { UsersModule } from './users';
import { DashboardModule } from './dashboard';
import { DepartmentsModule } from './departments';
import { InventoryModule } from './inventory';
import { IndentsModule } from './indents';
import { VendorsModule } from './vendors';
import { RequestsModule } from './requests';
import { BomListsModule } from './bom-lists';
import { BomFulfillmentModule } from './bom-lists/bom-fulfillment.module';
import { ApprovalHistoryModule } from './approval-history';
import { NotificationsModule } from './notifications';
import { CronJobsModule } from './cron';
import { ProjectsModule } from './projects';
import { CommunicationModule } from './communication/communication.module';
import { FixedAssetsModule } from './fixed-assets/fixed-assets.module';
import { AssetIntakesModule } from './asset-intakes/asset-intakes.module';
import { DatabaseManagerModule } from './database/database-manager.module';
import { PlatformCredentialsModule } from './platform-credentials/platform-credentials.module';
import { IntegrationsModule } from './integrations';
import { ExportsModule } from './exports/exports.module';
import { StorageModule } from './storage';
import { FeedbackModule } from './feedback';
import { CompaniesModule } from './companies';
import { SubscriptionsModule } from './subscriptions';
import { AssetLocationsModule } from './asset-locations';
import { DepreciationModule } from './depreciation';
import { FxModule } from './fx';
import { SettingsModule } from './settings';
import { NotesModule } from './notes/notes.module';
import { PushModule } from './push';
import { RequestLoggerMiddleware } from './common/middleware/request-logger.middleware';
import { limitFor } from './common/config/throttle';

@Module({
  imports: [
    // Rate limiting — two buckets, both per-IP. Tightest one wins:
    //   short:  60 req / 10 s   — kills burst scripts (login brute-force,
    //                             scraping loops). Bumped from 20 → 60
    //                             because logged-in users hitting a fresh
    //                             dashboard can easily fire 25+ parallel
    //                             requests (notifications + table data +
    //                             stats + custom-field defs + ...) on
    //                             first load and would hit the limit
    //                             through no fault of their own.
    //   default: 600 req / 60 s — sustained ceiling. Comfortable for a
    //                             tab open all day with notification polls
    //                             every ~30s + intermittent navigation.
    //                             Original 200/60 was 3-4× too tight.
    //
    // THROTTLE_MULTIPLIER raises both ceilings for automated runs. The e2e
    // suite opens fifteen pages in a few seconds — many page loads for a
    // person, not many for a loop — so it trips `short` and then fails
    // scattered, different tests on every run. Papering over 429s inside the
    // tests would hide a real throttle regression, and slowing the suite down
    // to human pace would cost minutes per run, so the limits are lifted for
    // the test environment instead and left exactly as they are everywhere
    // else. Unset or <= 1 means production behaviour.
    ThrottlerModule.forRoot([
      { name: 'short',   ttl: 10_000,  limit: limitFor(60) },
      { name: 'default', ttl: 60_000,  limit: limitFor(600) },
    ]),
    PrismaModule,
    HealthModule,
    ErrorLogModule,
    StorageModule,
    IntegrationsModule,
    ExportsModule,
    AuthModule,
    UsersModule,
    DashboardModule,
    DepartmentsModule,
    InventoryModule,
    IndentsModule,
    VendorsModule,
    RequestsModule,
    BomListsModule,
    BomFulfillmentModule,
    ApprovalHistoryModule,
    NotificationsModule,
    CronJobsModule,
    ProjectsModule,
    CommunicationModule,
    FixedAssetsModule,
    AssetIntakesModule,
    DatabaseManagerModule,
    PlatformCredentialsModule,
    FeedbackModule,
    CompaniesModule,
    SubscriptionsModule,
    AssetLocationsModule,
    DepreciationModule,
    FxModule,
    SettingsModule,
    NotesModule,
    PushModule,
  ],
  controllers: [],
  providers: [
    // Authentication is DEFAULT-ON. Every route needs a token unless it carries
    // @Public(). Previously this was per controller, which was airtight only
    // because every controller happened to remember it — a new one written
    // without the decorator would have been readable by anyone, and nothing
    // would have caught it. Same argument this file already makes below for
    // ViewOnlyInterceptor. Ordered before ThrottlerGuard so an unauthenticated
    // flood is rejected as unauthorised rather than counted against a limit.
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    // Apply rate limiting globally
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    // Blocks every write by a view-only account, API-wide. Registered
    // globally on purpose: a per-endpoint decorator is one forgotten
    // annotation away from a hole, and this has to hold for endpoints
    // that don't exist yet.
    {
      provide: APP_INTERCEPTOR,
      useClass: ViewOnlyInterceptor,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestLoggerMiddleware).forRoutes('*');
  }
}
