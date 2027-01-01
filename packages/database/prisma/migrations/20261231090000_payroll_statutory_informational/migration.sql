-- Informational statutory mode: PAYE/pension/NHF/NHIS amounts are shown on
-- payslips but not withheld (net pay stays the full salary). Snapshotted on
-- each payslip so historical slips render correctly after settings changes.
ALTER TABLE "PayrollSettings" ADD COLUMN "statutoryInformational" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payslip" ADD COLUMN "statutoryInformational" BOOLEAN NOT NULL DEFAULT false;
