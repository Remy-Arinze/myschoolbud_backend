-- Fee plan price changes: history, scheduling (next session) and changes to bills already sent.
ALTER TYPE "InvoiceAdjustmentType" ADD VALUE 'PRICE_INCREASE';
ALTER TYPE "InvoiceAdjustmentType" ADD VALUE 'PRICE_DECREASE';

CREATE TYPE "FeePriceEffective" AS ENUM ('NEXT_BILL', 'NEXT_SESSION', 'NOW');
CREATE TYPE "FeePriceChangeStatus" AS ENUM ('PENDING', 'SCHEDULED', 'APPLIED', 'REJECTED', 'CANCELLED');

CREATE TABLE "FeePriceChange" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "pocketId" TEXT NOT NULL,
    "effective" "FeePriceEffective" NOT NULL,
    "status" "FeePriceChangeStatus" NOT NULL,
    "afterSessionStart" TIMESTAMP(3),
    "cycleId" TEXT,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "changes" JSONB NOT NULL,
    "includePaid" BOOLEAN NOT NULL DEFAULT false,
    "notify" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "billsChanged" INTEGER NOT NULL DEFAULT 0,
    "netChange" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "requestedById" TEXT NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FeePriceChange_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FeePriceChange_pocketId_createdAt_idx" ON "FeePriceChange"("pocketId", "createdAt");
CREATE INDEX "FeePriceChange_schoolId_status_idx" ON "FeePriceChange"("schoolId", "status");
ALTER TABLE "FeePriceChange" ADD CONSTRAINT "FeePriceChange_pocketId_fkey" FOREIGN KEY ("pocketId") REFERENCES "FeePocket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "InvoiceAdjustment" ADD COLUMN "priceChangeId" TEXT;
CREATE INDEX "InvoiceAdjustment_priceChangeId_idx" ON "InvoiceAdjustment"("priceChangeId");
ALTER TABLE "InvoiceAdjustment" ADD CONSTRAINT "InvoiceAdjustment_priceChangeId_fkey" FOREIGN KEY ("priceChangeId") REFERENCES "FeePriceChange"("id") ON DELETE SET NULL ON UPDATE CASCADE;
