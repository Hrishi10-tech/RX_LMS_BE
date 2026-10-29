import { Module } from '@nestjs/common';
import { SettingsController } from './settings.controller';
import { ApprovalPolicyService } from './approval-policy.service';

/**
 * Organisation-wide policy the Super Admin owns.
 *
 * The service is exported because the approval policy is read at boot and the
 * gate in common/config/thresholds reads the cache it populates.
 */
@Module({
  controllers: [SettingsController],
  providers: [ApprovalPolicyService],
  exports: [ApprovalPolicyService],
})
export class SettingsModule {}
