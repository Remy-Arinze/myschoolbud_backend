-- A student leaving a school is recorded on their enrollment: when, why, a note and who did it.
ALTER TABLE "Enrollment" ADD COLUMN "endedAt" TIMESTAMP(3);
ALTER TABLE "Enrollment" ADD COLUMN "endReason" TEXT;
ALTER TABLE "Enrollment" ADD COLUMN "endNote" TEXT;
ALTER TABLE "Enrollment" ADD COLUMN "endedById" TEXT;

-- Transfers already completed: the old school's enrollments ended on the transfer
UPDATE "Enrollment" e
SET "endedAt" = t."completedAt", "endReason" = 'TRANSFERRED_OUT'
FROM "Transfer" t
WHERE t."studentId" = e."studentId" AND t."fromSchoolId" = e."schoolId"
  AND t.status = 'COMPLETED' AND t."completedAt" IS NOT NULL
  AND e."isActive" = false AND e."endedAt" IS NULL;
