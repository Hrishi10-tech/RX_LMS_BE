import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * One line being shelved from a received indent. The UI sends a different
 * subset per mode: `inventoryItemId` when merging into an existing item, or
 * `name`/`category`/`departmentId` when creating a new one — so all are
 * optional except `qty` (the amount actually received, ≥ 0).
 */
export class ReceiveIndentItemDto {
  @IsOptional()
  @IsString()
  indentItemId?: string;

  @IsOptional()
  @IsString()
  inventoryItemId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  name?: string;

  @IsNumber()
  @Min(0)
  qty!: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  unit?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  category?: string;

  @IsOptional()
  @IsString()
  departmentId?: string;

  /**
   * Where this received line is headed: onto the shelf as stock, or across to
   * Associate Finance to be registered as a fixed asset.
   *
   * The Receive-from-indent modal has always sent this on every line (it has a
   * per-line For Inventory / For Asset toggle), but it was never declared here
   * — and with `forbidNonWhitelisted: true` set globally in main.ts, an
   * undeclared property is a hard 400. The effect was that EVERY receive
   * submission failed with `items.0.property routeAs should not exist`, so
   * inventory could not shelve goods from any indent at all.
   *
   * ASSET routes the line to Finance as an AssetIntake instead of shelving it
   * as consumable stock — see `receiveFromIndent`. (It was refused outright for
   * a while, because the asset-intake destination did not exist in the backend
   * at all and shelving a capital item as stock is worse than refusing.)
   */
  @IsOptional()
  @IsIn(['INVENTORY', 'ASSET'])
  routeAs?: 'INVENTORY' | 'ASSET';
}

/**
 * Body for POST /inventory/receive-indent — shelve the goods from a received
 * indent. `vendorName` is only sent when the clerk picks a sourcing vendor.
 */
export class ReceiveIndentDto {
  @IsString()
  indentId!: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReceiveIndentItemDto)
  items!: ReceiveIndentItemDto[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  vendorName?: string;

  // A line for an ARCHIVED item: 'ask' (default) answers 409 so the screen can
  // ask; then 'unarchive' brings it back with the stock, 'new' makes a new row.
  @IsOptional()
  @IsIn(['ask', 'unarchive', 'new'])
  archived?: 'ask' | 'unarchive' | 'new';
}
