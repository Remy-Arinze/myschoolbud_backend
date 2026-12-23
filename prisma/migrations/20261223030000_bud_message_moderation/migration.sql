-- Bud moderation: what the check found in a student message (counts repeat attempts)
ALTER TABLE "BudMessage" ADD COLUMN "moderation" TEXT;
