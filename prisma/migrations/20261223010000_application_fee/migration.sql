-- Optional admission application fee, paid online after applying
ALTER TABLE "AdmissionPolicy" ADD COLUMN "applicationFee" INTEGER;

ALTER TABLE "AdmissionApplication"
  ADD COLUMN "feeAmount" INTEGER,
  ADD COLUMN "feeReference" TEXT,
  ADD COLUMN "feePaidAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "AdmissionApplication_feeReference_key" ON "AdmissionApplication"("feeReference");
