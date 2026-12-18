-- Schoolbud line: late joiners' payments are Schoolbud's for that student and don't come off the term bill
ALTER TABLE "Payment" ADD COLUMN "schoolbudLateShare" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "SchoolbudLineCredit" ADD COLUMN "lateAmount" DECIMAL(14,2) NOT NULL DEFAULT 0;
