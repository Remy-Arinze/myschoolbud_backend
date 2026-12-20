-- Bud is sold by usage (pricing plan phase 6b): Bud tokens = input + 4 x output tokens.
ALTER TABLE "BudPlan" ADD COLUMN IF NOT EXISTS "dailyTokens" INTEGER;
ALTER TABLE "BudPlan" ADD COLUMN IF NOT EXISTS "weeklyTokens" INTEGER;
ALTER TABLE "BudSubscription" ADD COLUMN IF NOT EXISTS "boostTokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "BudSubscription" ADD COLUMN IF NOT EXISTS "boostUntil" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "BudUsage" (
  "id" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  "subscriptionId" TEXT,
  "schoolId" TEXT,
  "kind" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "inputTokens" INTEGER NOT NULL,
  "outputTokens" INTEGER NOT NULL,
  "budTokens" INTEGER NOT NULL,
  "costMicroUsd" INTEGER NOT NULL,
  "fromBoost" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BudUsage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "BudUsage_studentId_createdAt_idx" ON "BudUsage"("studentId", "createdAt");
CREATE INDEX IF NOT EXISTS "BudUsage_schoolId_createdAt_idx" ON "BudUsage"("schoolId", "createdAt");
CREATE INDEX IF NOT EXISTS "BudUsage_createdAt_idx" ON "BudUsage"("createdAt");

-- The student plans, where a database was never seeded with them.
INSERT INTO "BudPlan" ("id", "slug", "name", "interval", "priceKobo", "aiCredits", "dailyCardLimit", "chatEnabled", "isActive", "forSchools", "createdAt", "updatedAt") VALUES
  ('bud_trial_ng', 'bud-trial', 'Bud Trial', 'TRIAL', 0, 0, 5, false, true, false, NOW(), NOW()),
  ('bud_monthly_ng', 'bud-monthly', 'Bud Monthly', 'MONTHLY', 180000, 0, NULL, true, true, false, NOW(), NOW()),
  ('bud_termly_ng', 'bud-termly', 'Bud Termly', 'TERMLY', 450000, 0, NULL, true, true, false, NOW(), NOW())
ON CONFLICT ("slug") DO NOTHING;

-- Allowances: a term buys 1.8M Bud tokens (about 500 replies), paced at 60k a day and 190k a week.
UPDATE "BudPlan" SET "aiCredits" = 1800000, "dailyTokens" = 60000, "weeklyTokens" = 190000 WHERE "slug" IN ('bud-termly', 'bud-school') OR ("forSchools" = true);
UPDATE "BudPlan" SET "aiCredits" = 600000, "dailyTokens" = 60000, "weeklyTokens" = 190000 WHERE "slug" = 'bud-monthly';
UPDATE "BudPlan" SET "aiCredits" = 100000, "dailyTokens" = 30000, "weeklyTokens" = 100000 WHERE "slug" = 'bud-trial';

-- Live subscriptions move to the new allowance; old message counts don't carry over.
UPDATE "BudSubscription" s SET "aiCredits" = p."aiCredits", "aiCreditsUsed" = 0
FROM "BudPlan" p WHERE p."id" = s."planId" AND s."status" IN ('ACTIVE', 'TRIAL');
