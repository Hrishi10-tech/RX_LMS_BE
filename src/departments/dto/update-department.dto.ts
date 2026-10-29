import { IsEnum, IsOptional, IsString, IsUUID } from 'class-validator';
import { IndentApprovalMode } from '@prisma/client';

export class UpdateDepartmentDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsUUID()
  parentId?: string;

  /** See CreateDepartmentDto — switchable after the fact. */
  @IsOptional()
  @IsEnum(IndentApprovalMode)
  indentApprovalMode?: IndentApprovalMode;
}
