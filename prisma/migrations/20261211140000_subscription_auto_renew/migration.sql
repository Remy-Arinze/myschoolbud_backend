-- Auto-renew: charge the school's saved Paystack card token when the paid period ends
ALTER TABLE "Subscription"
  ADD COLUMN "autoRenew" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "billingYearly" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "cardAuthorizationCode" TEXT,
  ADD COLUMN "cardLast4" TEXT,
  ADD COLUMN "cardBrand" TEXT,
  ADD COLUMN "cardBank" TEXT,
  ADD COLUMN "cardExpMonth" TEXT,
  ADD COLUMN "cardExpYear" TEXT,
  ADD COLUMN "cardSavedAt" TIMESTAMP(3),
  ADD COLUMN "renewalReminderFor" TIMESTAMP(3),
  ADD COLUMN "lastAutoChargeAt" TIMESTAMP(3),
  ADD COLUMN "autoChargeFailures" INTEGER NOT NULL DEFAULT 0;
