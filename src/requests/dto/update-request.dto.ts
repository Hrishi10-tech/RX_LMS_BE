import {
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Min,
  IsNumber,
} from 'class-validator';
import { Nature, DurationUnit } from '@prisma/client';

/**
 * Strict body for the generic `PATCH /requests/:id` — the issue-slip clerk's
 * inline field edits plus the "mark issued" confirm. This endpoint is heavily
 * used; the global ValidationPipe runs whitelist + forbidNonWhitelisted, so
 * every field the frontend can send MUST appear here or the request 400s.
 *
 * All fields are @IsOptional — callers PATCH partial subsets (usually a single
 * field). The service (`RequestsService.updateRequest`) enforces which fields
 * actually persist (`allowedFields`) and the money/stock semantics; this DTO
 * only gates shape + type.
 *
 * Field sources:
 *   - issuedConfirmedAt: IssueSlipsPage "Confirm issued" + BOM-slip mark-issued
 *   - qtyIssued / issueReason: IssueSlipsPage issued-qty edit (reason on shortfall)
 *   - issuedToName / issuedAt: IssueSlipsPage inline cell edits
 *   - itemName: IssueSlipsPage inline item-name edit (updates the InventoryItem)
 *   - nature / departmentId / requestedBy: additional keys the service's
 *     allowedFields accepts (kept so the DTO is a superset of the contract)
 */
export class UpdateRequestDto {
  // Physical issued quantity. Non-negative, up to 2 decimals (metres, kg) — qtyIssued < 0 is rejected
  // server-side too, but block it at the edge.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qtyIssued can have at most 2 decimals' })
  @Min(0, { message: 'qtyIssued cannot be negative' })
  qtyIssued?: number;

  // Justification that rides along with a qtyIssued shortfall edit.
  @IsOptional()
  @IsString()
  issueReason?: string;

  // Who physically received the items.
  @IsOptional()
  @IsString()
  issuedToName?: string;

  // When the items were issued (ISO 8601 string).
  @IsOptional()
  @IsDateString()
  issuedAt?: string;

  // Stamp set when the clerk confirms the slip as issued (ISO 8601 string).
  @IsOptional()
  @IsDateString()
  issuedConfirmedAt?: string;

  // Inline rename — the service applies this to the related InventoryItem.
  @IsOptional()
  @IsString()
  itemName?: string;

  @IsOptional()
  @IsEnum(Nature)
  nature?: Nature;

  // Sent with `nature: TEMPORARY` so the service can compute the new due
  // date. Declared here because the global ValidationPipe runs with
  // forbidNonWhitelisted — an undeclared field is a 400, not a silent drop,
  // so omitting these made switching back to Temporary impossible.
  @IsOptional()
  @IsInt()
  @Min(0)
  durationValue?: number;

  @IsOptional()
  @IsEnum(DurationUnit)
  durationUnit?: DurationUnit;

  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @IsOptional()
  @IsString()
  requestedBy?: string;
}
