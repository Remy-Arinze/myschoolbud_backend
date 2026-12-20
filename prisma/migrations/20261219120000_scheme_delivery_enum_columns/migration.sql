-- 20260907140000 made these columns TEXT while the schema declares enums, so every Prisma read of
-- SchemeOfWorkWeekDelivery failed ("type SchemeWeekDeliveryStatus does not exist"), including Bud's
-- daily plan. Values are kept: cast in place.
DO $$ BEGIN
  CREATE TYPE "SchemeWeekDeliveryStatus" AS ENUM ('PENDING', 'IN_PROGRESS', 'DELIVERED', 'SKIPPED', 'COMBINED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "SchemeOfWorkWeekDelivery" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "SchemeOfWorkWeekDelivery"
  ALTER COLUMN "status" TYPE "SchemeWeekDeliveryStatus" USING ("status"::text::"SchemeWeekDeliveryStatus");
ALTER TABLE "SchemeOfWorkWeekDelivery" ALTER COLUMN "status" SET DEFAULT 'PENDING';

ALTER TABLE "SchemeOfWorkWeekDelivery"
  ALTER COLUMN "catchUpReason" TYPE "SchemeDeliveryCatchUpReason" USING ("catchUpReason"::text::"SchemeDeliveryCatchUpReason");
