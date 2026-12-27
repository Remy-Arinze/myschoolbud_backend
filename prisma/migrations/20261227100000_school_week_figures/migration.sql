-- The proprietor view's weekly figures, one row per school per week
CREATE TABLE "SchoolWeekFigures" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "weekStart" DATE NOT NULL,
    "termLabel" TEXT,
    "students" INTEGER NOT NULL,
    "billed" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "collectedTerm" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "collectedWeek" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "owed" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "attendanceRate" DOUBLE PRECISION,
    "attendanceMarks" INTEGER NOT NULL DEFAULT 0,
    "resultsReleased" INTEGER NOT NULL DEFAULT 0,
    "classes" INTEGER NOT NULL DEFAULT 0,
    "teachers" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SchoolWeekFigures_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SchoolWeekFigures_schoolId_weekStart_key" ON "SchoolWeekFigures"("schoolId", "weekStart");
CREATE INDEX "SchoolWeekFigures_weekStart_idx" ON "SchoolWeekFigures"("weekStart");

ALTER TABLE "SchoolWeekFigures" ADD CONSTRAINT "SchoolWeekFigures_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
