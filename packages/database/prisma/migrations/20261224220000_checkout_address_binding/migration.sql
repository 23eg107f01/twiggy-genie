ALTER TABLE "CheckoutConfirmation"
  ADD COLUMN "addressId" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "addressHash" TEXT NOT NULL DEFAULT '';
