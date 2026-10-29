-- CreateTable
CREATE TABLE "DepartmentLead" (
    "userId" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DepartmentLead_pkey" PRIMARY KEY ("userId","departmentId")
);

-- AddForeignKey
ALTER TABLE "DepartmentLead" ADD CONSTRAINT "DepartmentLead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DepartmentLead" ADD CONSTRAINT "DepartmentLead_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;
