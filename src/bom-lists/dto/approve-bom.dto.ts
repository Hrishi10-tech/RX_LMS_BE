import { IsArray, IsOptional, IsUUID, ValidateNested, IsNumber, IsPositive } from 'class-validator';
import { Type } from 'class-transformer';
import { BomListItemInputDto } from './add-items.dto';
import { CreateBomListCustomItemDto } from './custom-items.dto';

/** One catalog-line qty change the reviewer made in the approval modal. */
export class ReviewerQtyUpdateDto {
  @IsUUID()
  itemId!: string;

  // Positive, at most 2 decimals (the column is Decimal(14,2)). A 0 or
  // negative qty used to reach the service, which wrote it straight to the line.
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty must be a number with at most 2 decimals' })
  @IsPositive({ message: 'qty must be greater than 0' })
  qty!: number;
}

/** One custom-line qty change the reviewer made in the approval modal. */
export class ReviewerCustomQtyUpdateDto {
  @IsUUID()
  customItemId!: string;

  // Positive, at most 2 decimals (the column is Decimal(14,2)). A 0 or
  // negative qty used to reach the service, which wrote it straight to the line.
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty must be a number with at most 2 decimals' })
  @IsPositive({ message: 'qty must be greater than 0' })
  qty!: number;
}

/**
 * Edits a manager/approver made to a SUBMITTED BOM inside the approval slip
 * before committing an Approve or a Send-back. Everything is optional — an
 * empty object is a no-op. Applied atomically inside the approve/send-back
 * transaction, then summarised into the requester's notification so they see
 * exactly what changed. Reuses the same validated item shapes as the editor.
 */
export class ReviewerEditsDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReviewerQtyUpdateDto)
  qtyUpdates?: ReviewerQtyUpdateDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReviewerCustomQtyUpdateDto)
  customQtyUpdates?: ReviewerCustomQtyUpdateDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BomListItemInputDto)
  newItems?: BomListItemInputDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateBomListCustomItemDto)
  newCustomItems?: CreateBomListCustomItemDto[];
}
