-- Versions of a published scheme: a draft that replaces the live one when published
ALTER TABLE "SchemeOfWork" ADD COLUMN "replacesSchemeId" TEXT;
CREATE INDEX "SchemeOfWork_replacesSchemeId_idx" ON "SchemeOfWork"("replacesSchemeId");
