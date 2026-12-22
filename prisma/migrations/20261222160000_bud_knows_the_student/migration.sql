-- Bud Phase 1: stored chat, memory, safety flags, safeguarding lead
ALTER TABLE "BudProfile" ADD COLUMN "memorySummary" TEXT;
ALTER TABLE "BudProfile" ADD COLUMN "memoryEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "BudProfile" ADD COLUMN "memoryUpdatedAt" TIMESTAMP(3);
ALTER TABLE "School" ADD COLUMN "safeguardingLeadUserId" TEXT;

CREATE TABLE "BudMessage" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BudMessage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "BudMessage_studentId_createdAt_idx" ON "BudMessage"("studentId", "createdAt");
ALTER TABLE "BudMessage" ADD CONSTRAINT "BudMessage_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "BudSafetyFlag" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "schoolId" TEXT,
    "category" TEXT NOT NULL,
    "excerpt" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "notifiedUserIds" TEXT[],
    "seenById" TEXT,
    "seenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BudSafetyFlag_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "BudSafetyFlag_schoolId_status_createdAt_idx" ON "BudSafetyFlag"("schoolId", "status", "createdAt");
CREATE INDEX "BudSafetyFlag_studentId_idx" ON "BudSafetyFlag"("studentId");
ALTER TABLE "BudSafetyFlag" ADD CONSTRAINT "BudSafetyFlag_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE CASCADE ON UPDATE CASCADE;
