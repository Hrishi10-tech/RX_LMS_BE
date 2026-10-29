import {
  Controller,
  Post,
  Get,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole } from '@prisma/client';
import { PlatformCredentialsService } from './platform-credentials.service';
import {
  MatchCredentialsDto,
  SetResetEmailDto,
  SetupVaultDto,
  UnlockVaultDto,
  CreateCredentialDto,
  UpdateCredentialDto,
  DeleteCredentialDto,
  ImportCredentialsDto,
  ChangeMasterPasswordDto,
  RequestOtpDto,
  ResetWithOtpDto,
} from './dto';

@Controller('platform-credentials')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PlatformCredentialsController {
  constructor(private readonly service: PlatformCredentialsService) {}

  // --- Super Admin endpoints (vault email config) ---

  @Get('reset-email')
  @Roles(UserRole.SUPER_ADMIN)
  async getResetEmail() {
    const email = await this.service.getResetEmail();
    return { email };
  }

  @Post('reset-email')
  @Roles(UserRole.SUPER_ADMIN)
  async setResetEmail(@Body() dto: SetResetEmailDto) {
    await this.service.setResetEmail(dto.email);
    return { message: 'Vault reset email updated' };
  }

  // --- Procurement + Finance endpoints ---
  // Finance shares the vault because they need vendor portal credentials
  // (vendor websites, payment portals, banking gateways) to actually
  // execute the payment leg of an indent. Same trust level as procurement
  // — they unlock with the master password, OTP-reset against the same
  // shared inbox.

  @Get('status')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async getStatus() {
    const isSetup = await this.service.isVaultSetup();
    return { isSetup };
  }

  @Post('setup')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async setup(@CurrentUser() user: any, @Body() dto: SetupVaultDto) {
    await this.service.setupMasterPassword(dto.masterPassword, user.id);
    return { message: 'Vault master password set up successfully' };
  }

  // Vault master-password endpoints — brute-force the master, get every
  // saved credential. Apply tight throttles so a compromised PROCUREMENT
  // session can't grind on the master password.
  @Throttle({ short: { limit: limitFor(3), ttl: 60_000 }, default: { limit: limitFor(3), ttl: 60_000 } })
  @Post('change-password')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async changePassword(@Body() dto: ChangeMasterPasswordDto) {
    await this.service.changeMasterPassword(dto.oldPassword, dto.newPassword);
    return { message: 'Master password changed successfully' };
  }

  @Throttle({ short: { limit: limitFor(5), ttl: 60_000 }, default: { limit: limitFor(5), ttl: 60_000 } })
  @Post('unlock')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async unlock(@Body() dto: UnlockVaultDto) {
    const credentials = await this.service.findAll(dto.masterPassword);
    return { credentials };
  }

  // Match a list of vendor names against the vault (used by the Finance
  // pay modal to surface vendor portal logins inline so the payer
  // doesn't have to switch to the Vault page mid-payment). Same trust
  // model + throttle as unlock — caller proves the master password
  // before any decryption.
  @Throttle({ short: { limit: limitFor(5), ttl: 60_000 }, default: { limit: limitFor(5), ttl: 60_000 } })
  @Post('match')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async match(@Body() dto: MatchCredentialsDto) {
    const matches = await this.service.matchByVendorNames(dto.masterPassword, dto.vendorNames || []);
    return { matches };
  }

  @Post()
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async create(@CurrentUser() user: any, @Body() dto: CreateCredentialDto) {
    const credential = await this.service.create(user, dto.masterPassword, {
      platform: dto.platform,
      loginId: dto.loginId,
      password: dto.password,
      notes: dto.notes,
    });
    return credential;
  }

  @Patch(':id')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async update(@Param('id') id: string, @Body() dto: UpdateCredentialDto) {
    const credential = await this.service.update(id, dto.masterPassword, {
      platform: dto.platform,
      loginId: dto.loginId,
      password: dto.password,
      notes: dto.notes,
    });
    return credential;
  }

  @Delete(':id')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async remove(@Param('id') id: string, @Body() dto: DeleteCredentialDto) {
    const valid = await this.service.verifyMasterPassword(dto.masterPassword);
    if (!valid) {
      throw new UnauthorizedException('Invalid master password');
    }
    await this.service.delete(id);
    return { message: 'Credential deleted successfully' };
  }

  // A reset OTP is a fixed 6-digit code valid for the 10-min window — without
  // a throttle an attacker with a PROCUREMENT/FINANCE session could grind all
  // 1e6 codes. Cap both the request (anti-spam on the shared inbox) and the
  // verify (anti-grind) at 5/min; the service also invalidates the OTP after
  // a wrong guess so a captured code can't be retried indefinitely.
  @Throttle({ short: { limit: limitFor(5), ttl: 60_000 }, default: { limit: limitFor(5), ttl: 60_000 } })
  @Post('request-otp')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async requestOtp(@Body() dto: RequestOtpDto) {
    await this.service.sendResetOtp(dto.email);
    return { message: 'OTP sent to your email' };
  }

  @Throttle({ short: { limit: limitFor(5), ttl: 60_000 }, default: { limit: limitFor(5), ttl: 60_000 } })
  @Post('reset-with-otp')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async resetWithOtp(@Body() dto: ResetWithOtpDto) {
    await this.service.resetWithOtp(dto.email, dto.otp, dto.newPassword);
    // Credentials are encrypted with VAULT_SECRET_KEY (a server-held key), not
    // the master password — so a master-password reset re-wraps access without
    // destroying the stored logins. They are PRESERVED, not wiped.
    return { message: 'Master password reset successfully. Your saved credentials have been preserved.' };
  }

  @Post('import')
  @Roles(UserRole.PROCUREMENT, UserRole.FINANCE)
  async importCredentials(
    @CurrentUser() user: any,
    @Body() dto: ImportCredentialsDto,
  ) {
    const result = await this.service.importBulk(
      user,
      dto.masterPassword,
      dto.entries,
    );
    return { imported: result.count };
  }
}
