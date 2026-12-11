-- Weekly teaching cap: school default (30) and an optional per-teacher override.
ALTER TABLE "TimetablePolicy" ADD COLUMN "maxPeriodsPerTeacherPerWeek" INTEGER NOT NULL DEFAULT 30;
ALTER TABLE "Teacher" ADD COLUMN "maxPeriodsPerWeek" INTEGER;
