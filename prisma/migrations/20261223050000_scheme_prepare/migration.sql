-- Prepare schemes: where a prepared scheme came from, and which run made it (so a run can be undone)
ALTER TABLE "SchemeOfWork" ADD COLUMN "copiedFromSchemeId" TEXT;
ALTER TABLE "SchemeOfWork" ADD COLUMN "prepareRunId" TEXT;
CREATE INDEX "SchemeOfWork_prepareRunId_idx" ON "SchemeOfWork"("prepareRunId");
