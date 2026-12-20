-- Bud AI plan is switched on per fee plan; the school no longer pays for everyone on its own bill.
ALTER TABLE "FeePocket" ADD COLUMN IF NOT EXISTS "includesBud" BOOLEAN NOT NULL DEFAULT false;

-- Schools that already put Bud in a fee plan keep it on that plan.
UPDATE "FeePocket" p SET "includesBud" = true
FROM "FinancePolicy" f
WHERE f."schoolId" = p."schoolId" AND f."budBundleMode" = 'FEES' AND f."budLinePocketId" = p."id";

UPDATE "FinancePolicy" SET "budBundleMode" = 'OFF', "budLinePocketId" = NULL WHERE "budBundleMode" <> 'OFF';

-- Prices (12/2026): students ₦4,500 a term or ₦1,800 a month; in school fees ₦2,900 a term (35% off).
UPDATE "BudPlan" SET "priceKobo" = 450000 WHERE "slug" = 'bud-termly';
UPDATE "BudPlan" SET "priceKobo" = 180000 WHERE "slug" = 'bud-monthly';
UPDATE "BudPlan" SET "priceKobo" = 290000, "name" = 'Bud AI study plan (school fees)' WHERE "slug" = 'bud-school' AND "customSchoolId" IS NULL;
UPDATE "FeeCategory" SET "name" = 'Bud AI study plan' WHERE "systemKey" = 'BUD_LINE' AND "name" = 'Bud study companion';
