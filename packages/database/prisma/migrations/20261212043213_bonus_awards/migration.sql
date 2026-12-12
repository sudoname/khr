-- CreateTable
CREATE TABLE "BonusAward" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "score" DECIMAL(5,2),
    "note" TEXT,
    "awardedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,

    CONSTRAINT "BonusAward_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BonusAward_companyId_idx" ON "BonusAward"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "BonusAward_employeeId_year_key" ON "BonusAward"("employeeId", "year");

-- AddForeignKey
ALTER TABLE "BonusAward" ADD CONSTRAINT "BonusAward_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─────────────────────────────────────────────────────────────────────────────
-- Fail-closed RLS for the new tenant table (same matrix as `rls_fail_closed`):
--   tenant_isolation  ALL     "companyId" = app_company_id()
--   platform_read     SELECT  app_scope() = 'platform'
-- khr_app CRUD grants arrive automatically via the ALTER DEFAULT PRIVILEGES
-- set up in `rls_enforcement_and_employee_seq`.
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['BonusAward']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING ("companyId" = app_company_id())',
      t
    );
    EXECUTE format('DROP POLICY IF EXISTS platform_read ON %I', t);
    EXECUTE format(
      'CREATE POLICY platform_read ON %I FOR SELECT USING (app_scope() = ''platform'')',
      t
    );
  END LOOP;
END
$$;
