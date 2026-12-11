-- Owner marker + who the owner lets see finance insights.
ALTER TABLE "SchoolAdmin" ADD COLUMN "isOwner" BOOLEAN NOT NULL DEFAULT false;

-- One owner per school: the earliest admin titled school_owner/proprietor, else the earliest
-- principal-level admin. Schools with neither get one picked lazily by the app later.
UPDATE "SchoolAdmin" sa SET "isOwner" = true
FROM (
  SELECT DISTINCT ON ("schoolId") "id"
  FROM "SchoolAdmin"
  WHERE lower("role") IN ('school_owner', 'proprietor', 'owner', 'proprietress') OR "accessTier" = 'PRINCIPAL'
  ORDER BY "schoolId",
           CASE WHEN lower("role") IN ('school_owner', 'proprietor', 'owner', 'proprietress') THEN 0 ELSE 1 END,
           "createdAt" ASC
) pick
WHERE sa."id" = pick."id";

CREATE TABLE "FinanceInsightsGrant" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "grantedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FinanceInsightsGrant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FinanceInsightsGrant_adminId_key" ON "FinanceInsightsGrant"("adminId");
CREATE INDEX "FinanceInsightsGrant_schoolId_idx" ON "FinanceInsightsGrant"("schoolId");
ALTER TABLE "FinanceInsightsGrant" ADD CONSTRAINT "FinanceInsightsGrant_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FinanceInsightsGrant" ADD CONSTRAINT "FinanceInsightsGrant_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "SchoolAdmin"("id") ON DELETE CASCADE ON UPDATE CASCADE;
