CREATE TABLE "PayoutAccountChange" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "bankCode" TEXT NOT NULL,
    "bankName" TEXT,
    "accountName" TEXT NOT NULL,
    "accountNumber" TEXT,
    "accountLast4" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'AWAITING_CODE',
    "codeHash" TEXT,
    "codeExpiresAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "confirmedAt" TIMESTAMP(3),
    "effectiveAt" TIMESTAMP(3),
    "cancelTokenHash" TEXT,
    "cancelledById" TEXT,
    "cancelledVia" TEXT,
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PayoutAccountChange_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PayoutAccountChange_cancelTokenHash_key" ON "PayoutAccountChange"("cancelTokenHash");
CREATE INDEX "PayoutAccountChange_schoolId_status_idx" ON "PayoutAccountChange"("schoolId", "status");
CREATE INDEX "PayoutAccountChange_status_effectiveAt_idx" ON "PayoutAccountChange"("status", "effectiveAt");
