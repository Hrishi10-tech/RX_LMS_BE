import { UserRole } from '@prisma/client';

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: UserRole;
  name: string;
  departmentId?: string | null;
  department?: { id: string; name: string } | null;
  adminDepartments?: Array<{
    departmentId: string;
    department?: { id: string; name: string };
  }>;
}
