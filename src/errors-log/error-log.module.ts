import { Global, Module } from '@nestjs/common';
import { ErrorLogController } from './error-log.controller';
import { ErrorLogService } from './error-log.service';

/**
 * Global so the exception filter can reach the service without every module
 * importing it — the filter is constructed once in main.ts and sees every
 * unhandled failure in the app.
 */
@Global()
@Module({
  controllers: [ErrorLogController],
  providers: [ErrorLogService],
  exports: [ErrorLogService],
})
export class ErrorLogModule {}
