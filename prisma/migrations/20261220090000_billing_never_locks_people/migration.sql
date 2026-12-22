-- When and why a school left its paid plan for Free
ALTER TABLE "Subscription" ADD COLUMN "movedToFreeAt" TIMESTAMP(3);
ALTER TABLE "Subscription" ADD COLUMN "movedToFreeReason" TEXT;

-- Billing no longer locks people out. Undo the old locks: students locked by a move to Free get
-- their place back, and paused teachers return. (Extra admins stay paused; they become view-only.)
UPDATE "Enrollment" SET "billingLocked" = false, "isActive" = true WHERE "billingLocked" = true;
UPDATE "Teacher" SET "billingSuspended" = false WHERE "billingSuspended" = true;
