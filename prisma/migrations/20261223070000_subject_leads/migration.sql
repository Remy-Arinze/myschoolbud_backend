-- Subject leads and week suggestions for schemes of work
ALTER TABLE "Subject" ADD COLUMN "leadTeacherId" TEXT;
CREATE INDEX "Subject_leadTeacherId_idx" ON "Subject"("leadTeacherId");

CREATE TABLE "SchemeWeekSuggestion" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "schemeId" TEXT NOT NULL,
    "weekId" TEXT NOT NULL,
    "authorTeacherId" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,
    "resolution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SchemeWeekSuggestion_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SchemeWeekSuggestion_schemeId_idx" ON "SchemeWeekSuggestion"("schemeId");
CREATE INDEX "SchemeWeekSuggestion_weekId_idx" ON "SchemeWeekSuggestion"("weekId");
CREATE INDEX "SchemeWeekSuggestion_schoolId_resolvedAt_idx" ON "SchemeWeekSuggestion"("schoolId", "resolvedAt");
ALTER TABLE "SchemeWeekSuggestion" ADD CONSTRAINT "SchemeWeekSuggestion_weekId_fkey" FOREIGN KEY ("weekId") REFERENCES "SchemeOfWorkWeek"("id") ON DELETE CASCADE ON UPDATE CASCADE;
