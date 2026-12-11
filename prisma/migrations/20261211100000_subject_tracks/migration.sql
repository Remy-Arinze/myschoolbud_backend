-- SS tracks (named sets of electives) and each student's own choices
CREATE TABLE "SubjectTrack" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "subjectIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SubjectTrack_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SubjectTrack_schoolId_name_key" ON "SubjectTrack"("schoolId", "name");
CREATE INDEX "SubjectTrack_schoolId_idx" ON "SubjectTrack"("schoolId");
ALTER TABLE "SubjectTrack" ADD CONSTRAINT "SubjectTrack_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ClassArm" ADD COLUMN "trackId" TEXT;
ALTER TABLE "ClassArm" ADD CONSTRAINT "ClassArm_trackId_fkey" FOREIGN KEY ("trackId") REFERENCES "SubjectTrack"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "StudentSubjectChoice" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "academicSessionId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StudentSubjectChoice_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StudentSubjectChoice_studentId_academicSessionId_subjectId_key" ON "StudentSubjectChoice"("studentId", "academicSessionId", "subjectId");
CREATE INDEX "StudentSubjectChoice_schoolId_academicSessionId_idx" ON "StudentSubjectChoice"("schoolId", "academicSessionId");
ALTER TABLE "StudentSubjectChoice" ADD CONSTRAINT "StudentSubjectChoice_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StudentSubjectChoice" ADD CONSTRAINT "StudentSubjectChoice_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StudentSubjectChoice" ADD CONSTRAINT "StudentSubjectChoice_academicSessionId_fkey" FOREIGN KEY ("academicSessionId") REFERENCES "AcademicSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StudentSubjectChoice" ADD CONSTRAINT "StudentSubjectChoice_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
