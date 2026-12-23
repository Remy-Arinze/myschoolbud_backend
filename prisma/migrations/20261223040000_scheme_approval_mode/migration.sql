-- Schemes of work: a three-way approval setting replaces the on/off switch.
-- Existing schools keep what they had: on = approve everything, off = publish straight away.
CREATE TYPE "SchemeApprovalMode" AS ENUM ('NONE', 'CHANGES', 'ALL');

ALTER TABLE "CurriculumPolicy" ADD COLUMN "schemeApprovalMode" "SchemeApprovalMode" NOT NULL DEFAULT 'CHANGES';

UPDATE "CurriculumPolicy"
SET "schemeApprovalMode" = CASE WHEN "schemeApprovalRequired" THEN 'ALL'::"SchemeApprovalMode" ELSE 'NONE'::"SchemeApprovalMode" END;

ALTER TABLE "CurriculumPolicy" DROP COLUMN "schemeApprovalRequired";
