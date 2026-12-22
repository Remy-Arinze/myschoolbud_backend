-- Bud replies now carry the student's school context and memory: about 1,200 Bud tokens a reply,
-- up from about 360. Limits rise 2.5x so students get about as many replies as before (decided
-- 22 Dec 2026, option A). Prices stay. Only plans still on the old limits change.
UPDATE "BudPlan" SET "dailyTokens" = 150000, "updatedAt" = now()
WHERE slug IN ('bud-monthly', 'bud-termly', 'bud-school') AND "dailyTokens" = 60000;

UPDATE "BudPlan" SET "weeklyTokens" = 475000, "updatedAt" = now()
WHERE slug IN ('bud-monthly', 'bud-termly', 'bud-school') AND "weeklyTokens" = 190000;

UPDATE "BudPlan" SET "aiCredits" = 1500000, "updatedAt" = now()
WHERE slug = 'bud-monthly' AND "aiCredits" = 600000;

UPDATE "BudPlan" SET "aiCredits" = 4500000, "updatedAt" = now()
WHERE slug IN ('bud-termly', 'bud-school') AND "aiCredits" = 1800000;

-- Running subscriptions copied their plan limit when bought: raise them by the same 2.5x.
UPDATE "BudSubscription" s SET "aiCredits" = round(s."aiCredits" * 2.5)::int, "updatedAt" = now()
FROM "BudPlan" p
WHERE s."planId" = p.id AND p.slug IN ('bud-monthly', 'bud-termly', 'bud-school')
  AND s.status = 'ACTIVE' AND s."aiCredits" > 0;
