-- The Bud migration (20260907140000) made these columns TEXT, but the schema declares enums, so
-- Prisma's enum casts fail ("type BudSubscriptionStatus does not exist"). Create the types and
-- convert the columns; existing values are already valid enum labels.
DO $$ BEGIN
  CREATE TYPE "BudPlanInterval" AS ENUM ('TRIAL', 'MONTHLY', 'TERMLY');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE "BudSubscriptionStatus" AS ENUM ('TRIAL', 'ACTIVE', 'PAST_DUE', 'CANCELLED', 'EXPIRED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE "StudySessionType" AS ENUM ('REVIEW', 'FLASHCARDS', 'QUIZ', 'TEACH_BACK', 'CHAT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "BudPlan" ALTER COLUMN "interval" TYPE "BudPlanInterval" USING ("interval"::"BudPlanInterval");

ALTER TABLE "BudSubscription" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "BudSubscription" ALTER COLUMN "status" TYPE "BudSubscriptionStatus" USING ("status"::"BudSubscriptionStatus");
ALTER TABLE "BudSubscription" ALTER COLUMN "status" SET DEFAULT 'TRIAL';

ALTER TABLE "StudySession" ALTER COLUMN "type" TYPE "StudySessionType" USING ("type"::"StudySessionType");
