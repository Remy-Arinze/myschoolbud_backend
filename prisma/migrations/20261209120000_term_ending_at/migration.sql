-- A term that has been asked to end, with time to undo before it locks.
ALTER TABLE "Term" ADD COLUMN "endingAt" TIMESTAMP(3);
CREATE INDEX "Term_endingAt_idx" ON "Term"("endingAt");
