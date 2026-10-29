import { IsEnum, IsOptional, IsString, IsUUID } from 'class-validator';
import { IndentApprovalMode } from '@prisma/client';

export class CreateDepartmentDto {
  @IsString()
  name!: string;

  @IsOptional()
  @IsUUID()
  parentId?: string;

  /**
   * How this department's indents get signed off: the manager AND the admin,
   * or either one. Optional — the column defaults to MANAGER_OPTIONAL, which
   * is what every department did before the setting existed.
   */
  @IsOptional()
  @IsEnum(IndentApprovalMode)
  indentApprovalMode?: IndentApprovalMode;
}
