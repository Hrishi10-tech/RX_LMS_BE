import { IsArray, IsBoolean, IsIn, IsOptional, IsString, ArrayNotEmpty } from 'class-validator';

/**
 * Bodies that were inline TypeScript annotations on `@Body()` — erased at
 * runtime, so nothing validated them. Faithful translations of those
 * annotations: same fields, same optionality. The pipe runs with
 * `forbidNonWhitelisted`, so inventing a field here would reject requests
 * that work today.
 */
export class BulkSetSharedDto {
  @IsArray()
  @ArrayNotEmpty({ message: 'Select at least one item.' })
  @IsString({ each: true })
  itemIds!: string[];

  @IsBoolean()
  isShared!: boolean;
}

export class MergeItemsDto {
  @IsArray()
  @ArrayNotEmpty({ message: 'Select at least one duplicate to merge in.' })
  @IsString({ each: true })
  duplicateIds!: string[];

  // 'sum' adds the duplicates' stock onto the survivor; 'keep' leaves the
  // survivor's figure alone. Whitelisted because it drives a branch, and a
  // typo silently taking the wrong one is a stock error nobody would notice.
  @IsOptional()
  @IsIn(['sum', 'keep'], { message: "stockMode must be 'sum' or 'keep'" })
  stockMode?: 'sum' | 'keep';
}

class CustomColumnValueEntry {
  @IsString()
  inventoryItemId!: string;

  @IsString()
  value!: string;
}

export class SetCustomColumnValuesDto {
  @IsArray()
  values!: CustomColumnValueEntry[];
}
