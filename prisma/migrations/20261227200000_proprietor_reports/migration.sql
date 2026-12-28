-- The proprietor's choices per school
ALTER TABLE "SchoolOwnership" ADD COLUMN "spendApproval" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "termReportOn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "termReportDueDays" INTEGER NOT NULL DEFAULT 14;

CREATE TABLE "ProprietorReport" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "periodKey" TEXT,
    "termLabel" TEXT,
    "title" TEXT NOT NULL,
    "body" JSONB,
    "status" TEXT NOT NULL DEFAULT 'SENT',
    "dueOn" TIMESTAMP(3),
    "remindedAt" TIMESTAMP(3),
    "askNote" TEXT,
    "requestedById" TEXT,
    "writtenById" TEXT,
    "sentAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProprietorReport_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SpendRequest" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "requestedById" TEXT NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "note" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SpendRequest_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProprietorFile" (
    "id" TEXT NOT NULL,
    "reportId" TEXT,
    "spendId" TEXT,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProprietorFile_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProprietorReport_schoolId_kind_periodKey_key" ON "ProprietorReport"("schoolId", "kind", "periodKey");
CREATE INDEX "ProprietorReport_schoolId_status_idx" ON "ProprietorReport"("schoolId", "status");
CREATE INDEX "ProprietorReport_schoolId_sentAt_idx" ON "ProprietorReport"("schoolId", "sentAt");
CREATE INDEX "SpendRequest_schoolId_status_idx" ON "SpendRequest"("schoolId", "status");
CREATE INDEX "SpendRequest_schoolId_createdAt_idx" ON "SpendRequest"("schoolId", "createdAt");
CREATE INDEX "ProprietorFile_reportId_idx" ON "ProprietorFile"("reportId");
CREATE INDEX "ProprietorFile_spendId_idx" ON "ProprietorFile"("spendId");

ALTER TABLE "ProprietorReport" ADD CONSTRAINT "ProprietorReport_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SpendRequest" ADD CONSTRAINT "SpendRequest_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProprietorFile" ADD CONSTRAINT "ProprietorFile_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "ProprietorReport"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProprietorFile" ADD CONSTRAINT "ProprietorFile_spendId_fkey" FOREIGN KEY ("spendId") REFERENCES "SpendRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
