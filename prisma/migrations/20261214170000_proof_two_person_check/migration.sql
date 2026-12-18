-- Optional two-person check on payment proofs
ALTER TABLE "FinancePolicy"
  ADD COLUMN "proofTwoPersonCheck" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "proofTwoPersonMinAmount" DECIMAL(14,2);

ALTER TABLE "Payment"
  ADD COLUMN "firstCheckedById" TEXT,
  ADD COLUMN "firstCheckedAt" TIMESTAMP(3);
