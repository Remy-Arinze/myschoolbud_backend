-- Phase 4: the Schoolbud line in fee plans
ALTER TABLE "FeeCategory" ADD COLUMN "systemKey" TEXT;
CREATE UNIQUE INDEX "FeeCategory_schoolId_systemKey_key" ON "FeeCategory"("schoolId", "systemKey");

ALTER TABLE "FinancePolicy" ADD COLUMN "schoolbudLineOn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "schoolbudLinePocketId" TEXT,
ADD COLUMN "schoolbudLineAmount" DECIMAL(14,2);

ALTER TABLE "InvoiceLine" ADD COLUMN "isSchoolbudLine" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN "schoolbudShare" DECIMAL(14,2) NOT NULL DEFAULT 0;

CREATE TABLE "SchoolbudLineCharge" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "invoiceLineId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "share" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SchoolbudLineCharge_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SchoolbudLineCharge_invoiceLineId_key" ON "SchoolbudLineCharge"("invoiceLineId");
CREATE UNIQUE INDEX "SchoolbudLineCharge_schoolId_studentId_periodKey_key" ON "SchoolbudLineCharge"("schoolId", "studentId", "periodKey");
CREATE INDEX "SchoolbudLineCharge_schoolId_periodKey_idx" ON "SchoolbudLineCharge"("schoolId", "periodKey");

CREATE TABLE "SchoolbudLineCredit" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reversedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SchoolbudLineCredit_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SchoolbudLineCredit_paymentId_key" ON "SchoolbudLineCredit"("paymentId");
CREATE INDEX "SchoolbudLineCredit_schoolId_idx" ON "SchoolbudLineCredit"("schoolId");
