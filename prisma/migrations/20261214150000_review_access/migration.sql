-- Schools under review now use their dashboard (with locks); they were stored inactive until verified.
UPDATE "School"
SET "isActive" = true
WHERE "registrationStatus" = 'UNAPPROVED' AND "isActive" = false AND "lifecycleStatus" = 'ACTIVE';
