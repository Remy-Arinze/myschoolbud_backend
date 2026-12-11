-- Teaching load: tunable ranges, approved overloads, and who made each assignment.
ALTER TABLE "TimetablePolicy" ADD COLUMN "minPeriodsPerTeacherPerWeek" INTEGER NOT NULL DEFAULT 18;
ALTER TABLE "TimetablePolicy" ADD COLUMN "nearFullPercent" INTEGER NOT NULL DEFAULT 90;
ALTER TABLE "Teacher" ADD COLUMN "minPeriodsPerWeek" INTEGER;
ALTER TABLE "Teacher" ADD COLUMN "loadNote" TEXT;
ALTER TABLE "Teacher" ADD COLUMN "overloadApprovedUpTo" INTEGER;
ALTER TABLE "Teacher" ADD COLUMN "overloadReason" TEXT;
ALTER TABLE "ClassTeacher" ADD COLUMN "origin" TEXT NOT NULL DEFAULT 'MANUAL';
