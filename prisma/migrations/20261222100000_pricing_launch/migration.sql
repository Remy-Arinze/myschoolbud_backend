-- Pricing launch (pricing plan, Phase 7): Core goes public, Pro moves to per-student term pricing,
-- Pro+ becomes Enterprise (a quoted deal for school groups). Data only.
-- Schools paying monthly for Pro keep their paid period and move to a term bill when it ends.

UPDATE "SubscriptionPlan"
SET "isPublic" = true, "updatedAt" = NOW()
WHERE "tierCode" = 'CORE' AND "customSchoolId" IS NULL;

-- Only when Pro has an active Nigeria price, so a database without one keeps selling it monthly
UPDATE "SubscriptionPlan" sp
SET "pricingModel" = 'PER_STUDENT_TERM', "updatedAt" = NOW()
WHERE sp."tierCode" = 'PRO' AND sp."customSchoolId" IS NULL AND sp."isPublic" = true
  AND EXISTS (SELECT 1 FROM "PlanPrice" pp WHERE pp."planId" = sp."id" AND pp."country" = 'NG' AND pp."isActive" = true);

UPDATE "SubscriptionPlan"
SET "name" = 'Enterprise',
    "description" = 'For school groups: one deal across all your schools',
    "cta" = 'Talk to us',
    "updatedAt" = NOW()
WHERE "tierCode" = 'PRO_PLUS' AND "customSchoolId" IS NULL;
