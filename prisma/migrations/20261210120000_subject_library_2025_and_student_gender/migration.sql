-- National subject library: field, edition and the 2025 template placement.
ALTER TABLE "NerdcSubject" ADD COLUMN "field" TEXT;
ALTER TABLE "NerdcSubject" ADD COLUMN "edition" TEXT NOT NULL DEFAULT 'CURRENT';
ALTER TABLE "NerdcSubject" ADD COLUMN "replacedByCode" TEXT;
ALTER TABLE "NerdcSubject" ADD COLUMN "offerings" JSONB;

-- Students keep their gender (admission applications already had it).
ALTER TABLE "Student" ADD COLUMN "gender" TEXT;
