-- Pricing plan phase 2: per-term bills
CREATE TYPE "TermBillKind" AS ENUM ('TERM', 'UPGRADE', 'HOLDING');
CREATE TYPE "TermBillStatus" AS ENUM ('OPEN', 'PAID', 'COVERED', 'WAIVED', 'VOID');

ALTER TABLE "Subscription"
  ADD COLUMN "billingModel" "PlanPricingModel" NOT NULL DEFAULT 'FLAT_PERIOD',
  ADD COLUMN "termBillingSince" TIMESTAMP(3),
  ADD COLUMN "pendingTier" "SubscriptionTier";

CREATE TABLE "SchoolTermBill" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "kind" "TermBillKind" NOT NULL DEFAULT 'TERM',
    "periodKey" TEXT NOT NULL,
    "yearKey" TEXT,
    "termNumber" INTEGER,
    "termsPerYear" INTEGER NOT NULL DEFAULT 3,
    "label" TEXT NOT NULL,
    "tier" "SubscriptionTier" NOT NULL,
    "planId" TEXT,
    "country" TEXT NOT NULL DEFAULT 'NG',
    "currency" TEXT NOT NULL DEFAULT 'NGN',
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "countDay" TIMESTAMP(3) NOT NULL,
    "students" INTEGER NOT NULL,
    "sectionCounts" JSONB,
    "breakdown" JSONB,
    "subtotal" DECIMAL(14,2) NOT NULL,
    "discount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "credit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "amountDue" DECIMAL(14,2) NOT NULL,
    "aiCredits" INTEGER NOT NULL DEFAULT 0,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "status" "TermBillStatus" NOT NULL DEFAULT 'OPEN',
    "startsTermBilling" BOOLEAN NOT NULL DEFAULT false,
    "coversTerms" INTEGER NOT NULL DEFAULT 1,
    "yearStudents" INTEGER,
    "coveredByBillId" TEXT,
    "amountPaid" DECIMAL(14,2),
    "paidAt" TIMESTAMP(3),
    "paidVia" TEXT,
    "paymentReference" TEXT,
    "note" TEXT,
    "actorUserId" TEXT,
    "reminderSentAt" TIMESTAMP(3),
    "lastChargeAt" TIMESTAMP(3),
    "chargeFailures" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SchoolTermBill_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SchoolTermBill_schoolId_periodKey_kind_key" ON "SchoolTermBill"("schoolId", "periodKey", "kind");
CREATE INDEX "SchoolTermBill_schoolId_status_idx" ON "SchoolTermBill"("schoolId", "status");
CREATE INDEX "SchoolTermBill_status_dueDate_idx" ON "SchoolTermBill"("status", "dueDate");

ALTER TABLE "SchoolTermBill" ADD CONSTRAINT "SchoolTermBill_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SchoolTermBill" ADD CONSTRAINT "SchoolTermBill_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;
