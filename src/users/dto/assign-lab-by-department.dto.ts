import { IsOptional, IsUUID } from 'class-validator';

/**
 * Bulk "put a whole department in one room".
 *
 * `labId` null unassigns everyone in that department instead — the undo for
 * a mis-clicked assignment.
 */
export class AssignLabByDepartmentDto {
  @IsUUID()
  departmentId!: string;

  @IsOptional()
  @IsUUID()
  labId?: string | null;
}
