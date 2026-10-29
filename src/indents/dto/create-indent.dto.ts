import { IsString, IsNumber, IsBoolean, IsUUID, IsArray, IsOptional, ValidateNested, ArrayMinSize, Min } from 'class-validator';
import { Type } from 'class-transformer';

import { CreateIndentItemDto } from './create-indent-item.dto';

export class CreateIndentDto {
  // Optional: omitted/null when the indent is not tied to a specific project (e.g. general lab use).
  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  @IsBoolean()
  emergency!: boolean;

  // Required when emergency=true. Free-text justification visible to Finance + Procurement.
  @IsOptional()
  @IsString()
  emergencyReason?: string;

  @IsUUID()
  departmentId!: string;

  @IsString()
  currency!: string;

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'grandTotal cannot be negative' })
  grandTotal?: number;

  @IsArray()
  @IsUUID('4', { each: true })
  @ArrayMinSize(1, { message: 'At least one responsible person is required.' })
  responsiblePersonIds!: string[];

  @IsArray()
  @ArrayMinSize(1, { message: 'An indent must have at least one item.' })
  @ValidateNested({ each: true })
  @Type(() => CreateIndentItemDto)
  items!: CreateIndentItemDto[];
}
