-- CreateEnum
CREATE TYPE "LoanStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'DISBURSED');

-- AlterTable
ALTER TABLE "PayrollRun" ADD COLUMN     "totalLoanDeductions" DECIMAL(18,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Payslip" ADD COLUMN     "loanDeduction" DECIMAL(18,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "EmployeeLoan" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "applicantId" TEXT NOT NULL,
    "applicationYear" INTEGER NOT NULL,
    "appliedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "monthlySalary" DECIMAL(18,2) NOT NULL,
    "principal" DECIMAL(18,2) NOT NULL,
    "termMonths" INTEGER NOT NULL,
    "status" "LoanStatus" NOT NULL DEFAULT 'PENDING',
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "disbursedById" TEXT,
    "disbursedAt" TIMESTAMP(3),
    "paymentReference" TEXT,
    "firstPeriod" INTEGER,

    CONSTRAINT "EmployeeLoan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LoanRepayment" (
    "companyId" TEXT NOT NULL,
    "loanId" TEXT NOT NULL,
    "payslipId" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,

    CONSTRAINT "LoanRepayment_pkey" PRIMARY KEY ("loanId","payslipId")
);

-- CreateIndex
CREATE INDEX "EmployeeLoan_companyId_status_firstPeriod_idx" ON "EmployeeLoan"("companyId", "status", "firstPeriod");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeLoan_companyId_employeeId_applicationYear_key" ON "EmployeeLoan"("companyId", "employeeId", "applicationYear");

-- CreateIndex
CREATE INDEX "LoanRepayment_companyId_payslipId_idx" ON "LoanRepayment"("companyId", "payslipId");

-- AddForeignKey
ALTER TABLE "EmployeeLoan" ADD CONSTRAINT "EmployeeLoan_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoanRepayment" ADD CONSTRAINT "LoanRepayment_loanId_fkey" FOREIGN KEY ("loanId") REFERENCES "EmployeeLoan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoanRepayment" ADD CONSTRAINT "LoanRepayment_payslipId_fkey" FOREIGN KEY ("payslipId") REFERENCES "Payslip"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "EmployeeLoan"
  ADD CONSTRAINT "loan_amount" CHECK ("principal" > 0 AND "principal" <= 5 * "monthlySalary"),
  ADD CONSTRAINT "loan_term" CHECK ("termMonths" BETWEEN 1 AND 12),
  ADD CONSTRAINT "loan_funding" CHECK (
    ("status" = 'DISBURSED') = ("disbursedAt" IS NOT NULL AND "firstPeriod" IS NOT NULL
      AND "paymentReference" IS NOT NULL AND "disbursedById" IS NOT NULL)
  );
ALTER TABLE "LoanRepayment" ADD CONSTRAINT "positive_repayment" CHECK ("amount" > 0);
ALTER TABLE "Payslip" ADD CONSTRAINT "nonnegative_loan_deduction" CHECK ("loanDeduction" >= 0);

ALTER TABLE "EmployeeLoan" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "EmployeeLoan" USING ("companyId" = app_company_id());
CREATE POLICY platform_read ON "EmployeeLoan" FOR SELECT USING (app_scope() = 'platform');

ALTER TABLE "LoanRepayment" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LoanRepayment" USING ("companyId" = app_company_id());
CREATE POLICY platform_read ON "LoanRepayment" FOR SELECT USING (app_scope() = 'platform');
