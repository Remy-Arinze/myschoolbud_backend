-- Phase 6: Bud for a whole school, on the term bill or as a fee-plan line
ALTER TABLE "InvoiceLine" ADD COLUMN "isBudLine" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN "budShare" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "FinancePolicy" ADD COLUMN "budBundleMode" TEXT NOT NULL DEFAULT 'OFF';
ALTER TABLE "FinancePolicy" ADD COLUMN "budLinePocketId" TEXT;
ALTER TABLE "SchoolTermBill" ADD COLUMN "budAmount" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "BudPlan" ADD COLUMN "forSchools" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "BudLineCharge" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "invoiceLineId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "paidOnline" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "paidAt" TIMESTAMP(3),
    "owed" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "billId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BudLineCharge_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BudLineCharge_invoiceLineId_key" ON "BudLineCharge"("invoiceLineId");
CREATE UNIQUE INDEX "BudLineCharge_schoolId_studentId_periodKey_key" ON "BudLineCharge"("schoolId", "studentId", "periodKey");
CREATE INDEX "BudLineCharge_schoolId_periodKey_idx" ON "BudLineCharge"("schoolId", "periodKey");
CREATE INDEX "BudLineCharge_schoolId_billId_idx" ON "BudLineCharge"("schoolId", "billId");

-- The school bundle: 400 naira (40000 kobo) per student per term in Nigeria
INSERT INTO "BudPlan" ("id", "slug", "name", "interval", "priceKobo", "aiCredits", "chatEnabled", "isActive", "forSchools", "createdAt", "updatedAt")
VALUES ('bud_school_ng', 'bud-school', 'Bud from your school', 'TERMLY', 40000, 1500, true, true, true, NOW(), NOW())
ON CONFLICT ("slug") DO NOTHING;
