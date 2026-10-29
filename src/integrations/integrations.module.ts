import { Global, Module } from '@nestjs/common';
import { SmtpService } from './smtp.service';
import { VaultCryptoService } from './vault-crypto.service';
import { GithubBackupService } from './github-backup.service';
import { S3BackupService } from './s3-backup.service';

@Global()
@Module({
  providers: [SmtpService, VaultCryptoService, GithubBackupService, S3BackupService],
  exports: [SmtpService, VaultCryptoService, GithubBackupService, S3BackupService],
})
export class IntegrationsModule {}
