-- DropIndex
DROP INDEX "EmploymentContract_employeeId_key";

-- CreateIndex
CREATE INDEX "EmploymentContract_employeeId_idx" ON "EmploymentContract"("employeeId");
