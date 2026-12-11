-- Option blocks: electives that run at the same time across a level's arms
CREATE TABLE "OptionBlock" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "classLevelId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "periodsPerWeek" INTEGER NOT NULL DEFAULT 3,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OptionBlock_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OptionBlock_classLevelId_name_key" ON "OptionBlock"("classLevelId", "name");
CREATE INDEX "OptionBlock_schoolId_idx" ON "OptionBlock"("schoolId");
ALTER TABLE "OptionBlock" ADD CONSTRAINT "OptionBlock_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OptionBlock" ADD CONSTRAINT "OptionBlock_classLevelId_fkey" FOREIGN KEY ("classLevelId") REFERENCES "ClassLevel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "OptionBlockOption" (
    "id" TEXT NOT NULL,
    "blockId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "teacherId" TEXT,
    CONSTRAINT "OptionBlockOption_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OptionBlockOption_blockId_subjectId_key" ON "OptionBlockOption"("blockId", "subjectId");
CREATE INDEX "OptionBlockOption_teacherId_idx" ON "OptionBlockOption"("teacherId");
ALTER TABLE "OptionBlockOption" ADD CONSTRAINT "OptionBlockOption_blockId_fkey" FOREIGN KEY ("blockId") REFERENCES "OptionBlock"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OptionBlockOption" ADD CONSTRAINT "OptionBlockOption_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OptionBlockOption" ADD CONSTRAINT "OptionBlockOption_teacherId_fkey" FOREIGN KEY ("teacherId") REFERENCES "Teacher"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "TimetablePeriod" ADD COLUMN "optionBlockId" TEXT;
CREATE INDEX "TimetablePeriod_optionBlockId_idx" ON "TimetablePeriod"("optionBlockId");
ALTER TABLE "TimetablePeriod" ADD CONSTRAINT "TimetablePeriod_optionBlockId_fkey" FOREIGN KEY ("optionBlockId") REFERENCES "OptionBlock"("id") ON DELETE SET NULL ON UPDATE CASCADE;
