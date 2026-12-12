-- Results release chain: score sheets, class results, student term reports

CREATE TYPE "ResultSheetStatus" AS ENUM ('OPEN', 'SUBMITTED', 'RETURNED');

CREATE TYPE "ClassResultStatus" AS ENUM ('OPEN', 'CHECKED', 'RELEASED');

ALTER TABLE "Grade" ADD COLUMN "isAbsent" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "GradingPolicy" ADD COLUMN "principalCommentBands" JSONB,
ADD COLUMN "showPositions" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "Term" ADD COLUMN "nextTermBegins" TIMESTAMP(3);

CREATE TABLE "ResultSheet" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "termId" TEXT NOT NULL,
    "classArmId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "status" "ResultSheetStatus" NOT NULL DEFAULT 'OPEN',
    "submittedById" TEXT,
    "submittedAt" TIMESTAMP(3),
    "returnedById" TEXT,
    "returnedAt" TIMESTAMP(3),
    "returnReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ResultSheet_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ClassResult" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "termId" TEXT NOT NULL,
    "classArmId" TEXT NOT NULL,
    "status" "ClassResultStatus" NOT NULL DEFAULT 'OPEN',
    "checkedById" TEXT,
    "checkedAt" TIMESTAMP(3),
    "releasedById" TEXT,
    "releasedAt" TIMESTAMP(3),
    "reopenedById" TEXT,
    "reopenedAt" TIMESTAMP(3),
    "reopenReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClassResult_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "StudentTermReport" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "termId" TEXT NOT NULL,
    "enrollmentId" TEXT NOT NULL,
    "classArmId" TEXT NOT NULL,
    "formTeacherComment" TEXT,
    "principalComment" TEXT,
    "snapshot" JSONB,
    "releasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StudentTermReport_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ResultSheet_schoolId_termId_idx" ON "ResultSheet"("schoolId", "termId");

CREATE UNIQUE INDEX "ResultSheet_termId_classArmId_subjectId_key" ON "ResultSheet"("termId", "classArmId", "subjectId");

CREATE INDEX "ClassResult_schoolId_termId_idx" ON "ClassResult"("schoolId", "termId");

CREATE UNIQUE INDEX "ClassResult_termId_classArmId_key" ON "ClassResult"("termId", "classArmId");

CREATE INDEX "StudentTermReport_schoolId_termId_idx" ON "StudentTermReport"("schoolId", "termId");

CREATE INDEX "StudentTermReport_classArmId_termId_idx" ON "StudentTermReport"("classArmId", "termId");

CREATE UNIQUE INDEX "StudentTermReport_termId_enrollmentId_key" ON "StudentTermReport"("termId", "enrollmentId");

ALTER TABLE "ResultSheet" ADD CONSTRAINT "ResultSheet_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ResultSheet" ADD CONSTRAINT "ResultSheet_termId_fkey" FOREIGN KEY ("termId") REFERENCES "Term"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ResultSheet" ADD CONSTRAINT "ResultSheet_classArmId_fkey" FOREIGN KEY ("classArmId") REFERENCES "ClassArm"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ResultSheet" ADD CONSTRAINT "ResultSheet_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ClassResult" ADD CONSTRAINT "ClassResult_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ClassResult" ADD CONSTRAINT "ClassResult_termId_fkey" FOREIGN KEY ("termId") REFERENCES "Term"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ClassResult" ADD CONSTRAINT "ClassResult_classArmId_fkey" FOREIGN KEY ("classArmId") REFERENCES "ClassArm"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "StudentTermReport" ADD CONSTRAINT "StudentTermReport_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "StudentTermReport" ADD CONSTRAINT "StudentTermReport_termId_fkey" FOREIGN KEY ("termId") REFERENCES "Term"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "StudentTermReport" ADD CONSTRAINT "StudentTermReport_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "Enrollment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "StudentTermReport" ADD CONSTRAINT "StudentTermReport_classArmId_fkey" FOREIGN KEY ("classArmId") REFERENCES "ClassArm"("id") ON DELETE CASCADE ON UPDATE CASCADE;
