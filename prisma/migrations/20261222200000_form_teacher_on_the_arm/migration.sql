-- A class's form/class teacher lives on the arm (ClassArm.classTeacherId), with a matching
-- primary-flagged ClassTeacher row. Older data kept it only as a row; copy those onto the arm
-- so every screen reads the same teacher. Safe to run twice.
UPDATE "ClassArm" a
SET "classTeacherId" = r."teacherId", "updatedAt" = now()
FROM (
  SELECT DISTINCT ON (ct."classArmId") ct."classArmId", ct."teacherId"
  FROM "ClassTeacher" ct
  WHERE ct."classArmId" IS NOT NULL AND ct."subjectId" IS NULL AND (ct."isPrimary" OR ct."isFormTeacher")
  ORDER BY ct."classArmId", ct."updatedAt" DESC
) r
WHERE a.id = r."classArmId" AND a."classTeacherId" IS NULL;

-- Rows marked only as form teacher get the primary flag the rest of the app reads.
UPDATE "ClassTeacher"
SET "isPrimary" = true, "updatedAt" = now()
WHERE "subjectId" IS NULL AND "isFormTeacher" = true AND "isPrimary" = false;
