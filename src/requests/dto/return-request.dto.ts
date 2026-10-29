import { IsString, IsOptional, IsUUID } from 'class-validator';

export class ReturnRequestDto {
  @IsString()
  condition!: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsUUID()
  returnedById?: string;
}
