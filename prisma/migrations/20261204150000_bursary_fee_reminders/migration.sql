-- Fee reminders: school-defined schedules and wording, plus email preferences.
ALTER TABLE "FinancePolicy" ADD COLUMN "remindersEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "FinancePolicy" ADD COLUMN "emailFeeNotices" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "FinancePolicy" ADD COLUMN "emailGuardians" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "FeeReminder" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "pocketId" TEXT,
    "offsetDays" INTEGER NOT NULL,
    "repeatEveryDays" INTEGER,
    "repeatUntilDays" INTEGER,
    "message" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FeeReminder_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FeeReminder_schoolId_isActive_idx" ON "FeeReminder"("schoolId", "isActive");
CREATE INDEX "FeeReminder_pocketId_idx" ON "FeeReminder"("pocketId");
ALTER TABLE "FeeReminder" ADD CONSTRAINT "FeeReminder_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FeeReminder" ADD CONSTRAINT "FeeReminder_pocketId_fkey" FOREIGN KEY ("pocketId") REFERENCES "FeePocket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
