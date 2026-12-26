-- School ownership (proprietor seat) and the review shared by new schools and ownership claims
ALTER TYPE "UserRole" ADD VALUE 'PROPRIETOR';

CREATE TYPE "OwnershipStatus" AS ENUM ('INVITED', 'IN_REVIEW', 'ACTIVE', 'REJECTED', 'ENDED');
CREATE TYPE "VerificationKind" AS ENUM ('SCHOOL', 'OWNERSHIP', 'SCHOOL_AND_OWNERSHIP');
CREATE TYPE "VerificationStatus" AS ENUM ('OPEN', 'IN_REVIEW', 'APPROVED', 'REJECTED');

CREATE TABLE "SchoolOwnership" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "userId" TEXT,
    "status" "OwnershipStatus" NOT NULL,
    "activeKey" TEXT,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "source" TEXT NOT NULL,
    "invitedById" TEXT,
    "inviteTokenHash" TEXT,
    "inviteExpiresAt" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3),
    "needsLightCheck" BOOLEAN NOT NULL DEFAULT false,
    "approvedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SchoolOwnership_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SchoolOwnership_activeKey_key" ON "SchoolOwnership"("activeKey");
CREATE UNIQUE INDEX "SchoolOwnership_inviteTokenHash_key" ON "SchoolOwnership"("inviteTokenHash");
CREATE INDEX "SchoolOwnership_schoolId_status_idx" ON "SchoolOwnership"("schoolId", "status");
CREATE INDEX "SchoolOwnership_userId_status_idx" ON "SchoolOwnership"("userId", "status");
CREATE INDEX "SchoolOwnership_email_idx" ON "SchoolOwnership"("email");
ALTER TABLE "SchoolOwnership" ADD CONSTRAINT "SchoolOwnership_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SchoolOwnership" ADD CONSTRAINT "SchoolOwnership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "VerificationReview" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "kind" "VerificationKind" NOT NULL,
    "status" "VerificationStatus" NOT NULL DEFAULT 'OPEN',
    "ownershipId" TEXT,
    "submittedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "decisionNote" TEXT,
    "checks" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "VerificationReview_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "VerificationReview_ownershipId_key" ON "VerificationReview"("ownershipId");
CREATE INDEX "VerificationReview_status_submittedAt_idx" ON "VerificationReview"("status", "submittedAt");
CREATE INDEX "VerificationReview_schoolId_idx" ON "VerificationReview"("schoolId");
ALTER TABLE "VerificationReview" ADD CONSTRAINT "VerificationReview_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "VerificationReview" ADD CONSTRAINT "VerificationReview_ownershipId_fkey" FOREIGN KEY ("ownershipId") REFERENCES "SchoolOwnership"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "VerificationDocument" (
    "id" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "recheckOn" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "VerificationDocument_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "VerificationDocument_reviewId_idx" ON "VerificationDocument"("reviewId");
ALTER TABLE "VerificationDocument" ADD CONSTRAINT "VerificationDocument_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "VerificationReview"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Today's owners move over: active, flagged for a light check, admin seat kept.
-- One per school: the admin marked as owner, else the earliest titled school owner / proprietor.
INSERT INTO "SchoolOwnership" ("id", "schoolId", "userId", "status", "activeKey", "firstName", "lastName", "email", "phone", "source", "needsLightCheck", "approvedAt", "createdAt", "updatedAt")
SELECT DISTINCT ON (a."schoolId")
    'own_' || md5(a."schoolId" || a."id"), a."schoolId", a."userId", 'ACTIVE', a."schoolId",
    a."firstName", a."lastName", COALESCE(u."email", ''), a."phone", 'MIGRATION', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "SchoolAdmin" a
JOIN "User" u ON u."id" = a."userId"
JOIN "School" s ON s."id" = a."schoolId"
WHERE (a."isOwner" = true OR lower(a."role") IN ('school_owner', 'proprietor', 'proprietress', 'owner'))
  AND s."registrationStatus" <> 'REJECTED'
ORDER BY a."schoolId", a."isOwner" DESC, a."createdAt" ASC;
