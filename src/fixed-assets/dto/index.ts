import { IsDateString, IsNumber, IsObject, IsOptional, IsString, IsNotEmpty, IsEnum, MaxLength } from 'class-validator';
import { FixedAssetApprovalStatus, FixedAssetProposalType } from '@prisma/client';

/**
 * Fixed-asset action bodies. These were inline TypeScript annotations on
 * `@Body()`, erased at runtime, so none of them were checked.
 *
 * Faithful translations: same fields, same optionality. The pipe runs with
 * `forbidNonWhitelisted`, so nothing is invented here that the handler did
 * not already declare.
 *
 * `proposedChanges` stays an open object on purpose — it is a patch over an
 * asset whose legal keys the approvals service owns, and a second list here
 * would be free to drift from it and start rejecting valid proposals.
 */
const NOTE_MAX = 2000;

export class TransferAssetDto {
  @IsString()
  @IsNotEmpty({ message: 'newCustodianId is required.' })
  newCustodianId!: string;

  @IsString()
  @IsNotEmpty({ message: 'A transfer needs a reason.' })
  @MaxLength(NOTE_MAX)
  reason!: string;
}

export class DisposeAssetDto {
  // Nullable as well as optional: the UI sends explicit nulls to clear these.
  @IsOptional()
  @IsNumber()
  proceeds?: number | null;

  @IsOptional()
  @IsDateString({}, { message: 'disposedOn must be a date.' })
  disposedOn?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  note?: string | null;
}

export class OpeningDepreciationDto {
  @IsNumber()
  accumulated!: number;

  @IsDateString({}, { message: 'asOf must be a date.' })
  asOf!: string;
}

export class AssetMaintenanceDto {
  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  notes?: string;
}

export class SubmitAssetProposalDto {
  @IsEnum(FixedAssetProposalType)
  proposalType!: FixedAssetProposalType;

  @IsOptional()
  @IsString()
  fixedAssetId?: string;

  @IsObject()
  proposedChanges!: Record<string, any>;

  // 'DRAFT' parks the proposal in the proposer's drafts; omitted or 'PENDING'
  // sends it straight to the reviewer queue.
  @IsOptional()
  @IsEnum(FixedAssetApprovalStatus)
  status?: FixedAssetApprovalStatus;
}

export class EditAssetProposalDto {
  @IsObject()
  proposedChanges!: Record<string, any>;
}

export class ApproveProposalDto {
  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  comment?: string;
}

export class RejectProposalDto {
  @IsString()
  @IsNotEmpty({ message: 'A rejection needs a comment — the proposer sees it.' })
  @MaxLength(NOTE_MAX)
  comment!: string;
}
export * from './custom-field.dto';
export * from './asset.dto';
