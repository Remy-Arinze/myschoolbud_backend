-- Bursary: fee pockets (standing fees billed per term/session/once) and per-class line pricing.

-- CreateEnum
CREATE TYPE "FeeRecurrence" AS ENUM ('PER_TERM', 'PER_SESSION', 'ONE_OFF');

-- CreateEnum
CREATE TYPE "FeePocketStatus" AS ENUM ('ACTIVE', 'PAUSED', 'ARCHIVED');

ALTER TABLE "FeeStructure" ADD COLUMN     "pocketId" TEXT;
ALTER TABLE "FeeStructureLine" ADD COLUMN     "appliesTo" JSONB;

-- CreateTable
CREATE TABLE "FeePocket" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "template" TEXT,
    "recurrence" "FeeRecurrence" NOT NULL DEFAULT 'PER_TERM',
    "status" "FeePocketStatus" NOT NULL DEFAULT 'ACTIVE',
    "autoBill" BOOLEAN NOT NULL DEFAULT true,
    "dueOffsetDays" INTEGER NOT NULL DEFAULT 14,
    "setup" JSONB NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FeePocket_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FeePocket_schoolId_status_idx" ON "FeePocket"("schoolId", "status");

-- CreateIndex
CREATE INDEX "FeeStructure_pocketId_idx" ON "FeeStructure"("pocketId");

-- AddForeignKey
ALTER TABLE "FeePocket" ADD CONSTRAINT "FeePocket_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeeStructure" ADD CONSTRAINT "FeeStructure_pocketId_fkey" FOREIGN KEY ("pocketId") REFERENCES "FeePocket"("id") ON DELETE SET NULL ON UPDATE CASCADE;

