-- Who releases results (admin or form teacher, per section), a term release date, and the student notice marker

CREATE TYPE "ResultsReleaser" AS ENUM ('ADMIN', 'FORM_TEACHER');

ALTER TABLE "GradingPolicy"
  ADD COLUMN "primaryResultsReleaser" "ResultsReleaser" NOT NULL DEFAULT 'ADMIN',
  ADD COLUMN "secondaryResultsReleaser" "ResultsReleaser" NOT NULL DEFAULT 'ADMIN',
  DROP COLUMN "gradeApprovalRequired",
  DROP COLUMN "gradeApproverRoles";

ALTER TABLE "Term" ADD COLUMN "resultsReleaseAt" TIMESTAMP(3);

ALTER TABLE "ClassResult" ADD COLUMN "studentsNotifiedAt" TIMESTAMP(3);

-- Classes already released have already told their students
UPDATE "ClassResult" SET "studentsNotifiedAt" = "releasedAt" WHERE "status" = 'RELEASED' AND "releasedAt" IS NOT NULL;
