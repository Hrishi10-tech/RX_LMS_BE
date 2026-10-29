import { IsNumber, IsString, IsUUID, MaxLength, Min, ValidateIf } from 'class-validator';

/**
 * Set one project's reservation against an inventory item.
 *
 * `allottedQty` is ABSOLUTE — "make it 3", not "add 3". The Allot Items page
 * shows the current figure, so absolute is what the user is expressing, and it
 * makes a retry or a double-click idempotent instead of doubling the number.
 *
 * The global ValidationPipe runs with forbidNonWhitelisted, so anything not
 * declared here is a hard 400 rather than a field that is silently dropped.
 */
export class SetAllotmentDto {
  @IsUUID()
  projectId!: string;

  // Two decimal places to match InventoryItem.stock — some stock is measured
  // in metres or litres, not whole units.
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  allottedQty!: number;

  // Where this project's share physically sits. Three states, all distinct:
  //
  //   omitted    -> leave what is stored alone (a quantity-only edit)
  //   null / ''  -> clear it, so the allotment falls back to the item's
  //                 own location
  //   a string   -> override the item's location for this project
  //
  // `@ValidateIf` rather than `@IsOptional()`: IsOptional skips undefined AND
  // null, so an explicit null would bypass validation entirely — and null is
  // the value that means "clear". This shape lets undefined skip, accepts an
  // explicit null, and still rejects a number or an object.
  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsString()
  @MaxLength(100)
  rackAddress?: string | null;

  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsString()
  @MaxLength(100)
  containerName?: string | null;

  @ValidateIf((_, v) => v !== undefined && v !== null)
  @IsString()
  @MaxLength(100)
  trayNumber?: string | null;
}

/**
 * Move some of one project's reservation to another project, or back into the
 * unallotted pool (`toProjectId` null). The Issue slip's "Move N" button.
 *
 * RELATIVE on purpose — the opposite of SetAllotmentDto. Moving is "take 3
 * from Watch", and two absolute PATCHes built from a screen loaded a minute
 * ago overwrote whatever another clerk had saved since, and left the move
 * half-done when the second one failed. The server takes `qty` off what the
 * donor holds NOW, refusing if it no longer holds that much.
 */
export class MoveAllotmentDto {
  @IsUUID()
  fromProjectId!: string;

  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  toProjectId!: string | null;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  qty!: number;
}
