-- Admissions as stages: screening (exam or interview), an offer the family accepts, then enrolment.
ALTER TYPE "AdmissionStatus" ADD VALUE IF NOT EXISTS 'SCREENING';
ALTER TYPE "AdmissionStatus" ADD VALUE IF NOT EXISTS 'OFFERED';
ALTER TYPE "AdmissionStatus" ADD VALUE IF NOT EXISTS 'OFFER_ACCEPTED';
ALTER TYPE "AdmissionStatus" ADD VALUE IF NOT EXISTS 'WITHDRAWN';

ALTER TABLE "AdmissionApplication"
  ADD COLUMN "screeningType" TEXT,
  ADD COLUMN "screeningAt" TIMESTAMP(3),
  ADD COLUMN "screeningVenue" TEXT,
  ADD COLUMN "screeningNote" TEXT,
  ADD COLUMN "screeningResult" TEXT,
  ADD COLUMN "screeningScore" TEXT,
  ADD COLUMN "screeningRemarks" TEXT,
  ADD COLUMN "offerClassArmId" TEXT,
  ADD COLUMN "offeredAt" TIMESTAMP(3),
  ADD COLUMN "offerExpiresAt" TIMESTAMP(3),
  ADD COLUMN "offerLetter" TEXT,
  ADD COLUMN "respondedAt" TIMESTAMP(3),
  ADD COLUMN "familyNote" TEXT,
  ADD COLUMN "timeline" JSONB;

ALTER TABLE "AdmissionPolicy"
  ADD COLUMN "offerLetterTemplate" TEXT,
  ADD COLUMN "offerValidDays" INTEGER NOT NULL DEFAULT 14;
