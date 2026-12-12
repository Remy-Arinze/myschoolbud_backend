-- The email a saved card was authorised under (Paystack requires it to charge the card)
ALTER TABLE "Subscription" ADD COLUMN "cardEmail" TEXT;
