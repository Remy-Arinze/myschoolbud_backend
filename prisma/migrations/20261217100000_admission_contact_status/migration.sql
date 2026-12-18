-- Applications without a child email (the parent's email is the contact), and a status link for families
ALTER TABLE "AdmissionApplication" ALTER COLUMN "email" DROP NOT NULL;
ALTER TABLE "AdmissionApplication" ADD COLUMN "statusToken" TEXT;
UPDATE "AdmissionApplication" SET "statusToken" = md5(random()::text || id) WHERE "statusToken" IS NULL;
CREATE UNIQUE INDEX "AdmissionApplication_statusToken_key" ON "AdmissionApplication"("statusToken");
