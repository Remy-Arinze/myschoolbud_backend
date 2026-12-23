-- Class resources: subject + topic, whole-level sharing, links and videos (files become optional)
ALTER TABLE "ClassResource" ALTER COLUMN "fileName" DROP NOT NULL;
ALTER TABLE "ClassResource" ALTER COLUMN "filePath" DROP NOT NULL;
ALTER TABLE "ClassResource" ALTER COLUMN "fileSize" DROP NOT NULL;
ALTER TABLE "ClassResource" ALTER COLUMN "mimeType" DROP NOT NULL;

ALTER TABLE "ClassResource" ADD COLUMN "schoolId" TEXT;
ALTER TABLE "ClassResource" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'FILE';
ALTER TABLE "ClassResource" ADD COLUMN "url" TEXT;
ALTER TABLE "ClassResource" ADD COLUMN "videoId" TEXT;
ALTER TABLE "ClassResource" ADD COLUMN "startSeconds" INTEGER;
ALTER TABLE "ClassResource" ADD COLUMN "endSeconds" INTEGER;
ALTER TABLE "ClassResource" ADD COLUMN "subjectId" TEXT;
ALTER TABLE "ClassResource" ADD COLUMN "topic" TEXT;
ALTER TABLE "ClassResource" ADD COLUMN "classLevelId" TEXT;

CREATE INDEX "ClassResource_classLevelId_idx" ON "ClassResource"("classLevelId");
CREATE INDEX "ClassResource_subjectId_idx" ON "ClassResource"("subjectId");
CREATE INDEX "ClassResource_schoolId_idx" ON "ClassResource"("schoolId");

ALTER TABLE "ClassResource" ADD CONSTRAINT "ClassResource_classLevelId_fkey" FOREIGN KEY ("classLevelId") REFERENCES "ClassLevel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ClassResource" ADD CONSTRAINT "ClassResource_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject"("id") ON DELETE SET NULL ON UPDATE CASCADE;
