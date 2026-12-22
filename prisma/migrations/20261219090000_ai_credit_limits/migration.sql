-- Per-person AI credit limits (students, share cap, personal exceptions)
ALTER TABLE "CurriculumPolicy" ADD COLUMN "aiCreditLimitPerStudent" INTEGER;
ALTER TABLE "CurriculumPolicy" ADD COLUMN "aiCreditStudentSharePercent" INTEGER;
ALTER TABLE "CurriculumPolicy" ADD COLUMN "aiCreditPersonalLimits" JSONB;

-- Usage per person per period
CREATE INDEX "AiUsageLog_schoolId_createdAt_userId_idx" ON "AiUsageLog"("schoolId", "createdAt", "userId");
