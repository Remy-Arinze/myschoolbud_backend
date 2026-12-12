-- Online assessments feed score-sheet columns: which column an assessment counts toward,
-- and which assessment a grade came from
ALTER TABLE "Assessment" ADD COLUMN "resultColumnKey" TEXT;
ALTER TABLE "Grade" ADD COLUMN "assessmentId" TEXT;
CREATE INDEX "Grade_assessmentId_idx" ON "Grade"("assessmentId");
ALTER TABLE "Grade" ADD CONSTRAINT "Grade_assessmentId_fkey" FOREIGN KEY ("assessmentId") REFERENCES "Assessment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Link marks already written by the grading flow: same enrollment's subject, term and the assessment's title
UPDATE "Grade" g
SET "assessmentId" = a."id"
FROM "Assessment" a
WHERE g."assessmentId" IS NULL
  AND g."subjectId" = a."subjectId"
  AND g."termId" IS NOT DISTINCT FROM a."termId"
  AND g."assessmentName" = a."title"
  AND g."teacherId" = a."teacherId";
