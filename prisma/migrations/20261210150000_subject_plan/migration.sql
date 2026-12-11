-- Per-level subject plan: which subjects each class level takes and how many periods a week.
CREATE TABLE "SubjectPlanEntry" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "classLevelId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'COMPULSORY',
    "periodsPerWeek" INTEGER NOT NULL DEFAULT 2,
    "doublesPerWeek" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SubjectPlanEntry_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SubjectPlanEntry_classLevelId_subjectId_key" ON "SubjectPlanEntry"("classLevelId", "subjectId");
CREATE INDEX "SubjectPlanEntry_schoolId_idx" ON "SubjectPlanEntry"("schoolId");
ALTER TABLE "SubjectPlanEntry" ADD CONSTRAINT "SubjectPlanEntry_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SubjectPlanEntry" ADD CONSTRAINT "SubjectPlanEntry_classLevelId_fkey" FOREIGN KEY ("classLevelId") REFERENCES "ClassLevel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SubjectPlanEntry" ADD CONSTRAINT "SubjectPlanEntry_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
