-- Per-student, per-term pricing (pricing plan, phase 1)

-- CreateEnum
CREATE TYPE "PlanPricingModel" AS ENUM ('FLAT_PERIOD', 'PER_STUDENT_TERM');

-- AlterEnum
ALTER TYPE "SubscriptionTier" ADD VALUE 'CORE' BEFORE 'PRO';

-- AlterTable
ALTER TABLE "SubscriptionPlan" ADD COLUMN "aiCreditsPerStudent" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "minAiCredits" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "pricingModel" "PlanPricingModel" NOT NULL DEFAULT 'FLAT_PERIOD',
ADD COLUMN "volumeBands" JSONB;

-- CreateTable
CREATE TABLE "PlanPrice" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "termPricePerStudent" DECIMAL(14,2) NOT NULL,
    "termMinimum" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "processingFee" DECIMAL(14,2),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlanPrice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlanPrice_country_idx" ON "PlanPrice"("country");

-- CreateIndex
CREATE UNIQUE INDEX "PlanPrice_planId_country_key" ON "PlanPrice"("planId", "country");

-- AddForeignKey
ALTER TABLE "PlanPrice" ADD CONSTRAINT "PlanPrice_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
