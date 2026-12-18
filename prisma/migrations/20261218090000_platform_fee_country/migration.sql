-- Processing fee per country, and Nigeria's fee goes from 50 to 100 naira (pricing plan, Phase 5)
ALTER TABLE "PlatformFeeSetting" ADD COLUMN "country" TEXT NOT NULL DEFAULT 'NG';
CREATE INDEX "PlatformFeeSetting_country_effectiveFrom_idx" ON "PlatformFeeSetting"("country", "effectiveFrom");
INSERT INTO "PlatformFeeSetting" ("id", "country", "amountKobo", "effectiveFrom", "reason", "createdAt")
VALUES ('pfs_ng_100_202612', 'NG', 10000, NOW(), 'Per-student pricing: processing fee 100 naira (Phase 5)', NOW());
