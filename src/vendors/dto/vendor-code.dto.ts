import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';

// Trims a string value before validation so whitespace-only input (e.g. a
// vendorName of "   ") collapses to "" and is caught by MinLength(1) — class
// -validator's length checks otherwise count spaces as real characters.
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * Body shape for `POST /vendor-codes`. The auto-generated `vendorCode` is
 * NOT accepted from the client — the controller computes it from
 * `vendorName + section`. Anything outside this allow-list is silently
 * stripped by Nest's whitelist transformer, so wrong field names produce
 * a clean 400 instead of a Prisma 500.
 */
export class CreateVendorCodeDto {
  @IsString()
  @Transform(trim)
  @MinLength(1, { message: 'vendorName is required.' })
  @MaxLength(120)
  vendorName!: string;

  @IsOptional()
  @IsString()
  productDealt?: string;

  @IsOptional()
  @IsString()
  vendorType?: string;

  @IsOptional()
  @IsString()
  location?: string;

  @IsOptional()
  @IsEmail({}, { message: 'email must be a valid email address.' })
  email?: string;

  @IsOptional()
  @IsString()
  contactNo?: string;

  @IsOptional()
  @IsString()
  contactPerson?: string;

  /** "DOMESTIC" | "INTERNATIONAL" — defaults to DOMESTIC at the schema level. */
  @IsOptional()
  @IsIn(['DOMESTIC', 'INTERNATIONAL'])
  category?: string;

  /** "product" | "service" — drives the auto-code prefix. */
  @IsOptional()
  @IsIn(['product', 'service'])
  section?: string;

  /** true = responsive (default), false = unresponsive — used for filter tagging. */
  @IsOptional()
  @IsBoolean()
  responsive?: boolean;
}

/**
 * Partial — every field is optional. Same whitelist as Create; rejects
 * unknown field names with a clear 400.
 */
export class UpdateVendorCodeDto {
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(1)
  @MaxLength(120)
  vendorName?: string;

  @IsOptional() @IsString() productDealt?: string;
  @IsOptional() @IsString() vendorType?: string;
  @IsOptional() @IsString() location?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() contactNo?: string;
  @IsOptional() @IsString() contactPerson?: string;
  @IsOptional() @IsIn(['DOMESTIC', 'INTERNATIONAL']) category?: string;
  @IsOptional() @IsIn(['product', 'service']) section?: string;
  @IsOptional() @IsBoolean() responsive?: boolean;
}
