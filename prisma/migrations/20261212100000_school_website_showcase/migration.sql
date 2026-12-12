-- Public website showcase for schools (opt-in, off by default)
ALTER TABLE "School" ADD COLUMN "showcaseOnWebsite" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "School" ADD COLUMN "showcaseQuote" TEXT;
ALTER TABLE "School" ADD COLUMN "showcaseQuoteBy" TEXT;
ALTER TABLE "School" ADD COLUMN "showcaseConsentAt" TIMESTAMP(3);
ALTER TABLE "School" ADD COLUMN "showcaseOrder" INTEGER;
