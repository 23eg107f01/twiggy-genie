CREATE TYPE "OrderStatus_new" AS ENUM ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED');

ALTER TABLE "Order" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Order" ALTER COLUMN "status" TYPE "OrderStatus_new"
  USING (CASE "status"::TEXT WHEN 'PENDING' THEN 'PLACED' WHEN 'CONFIRMED' THEN 'ACCEPTED' ELSE "status"::TEXT END)::"OrderStatus_new";
ALTER TABLE "OrderStatusHistory" ALTER COLUMN "status" TYPE "OrderStatus_new"
  USING (CASE "status"::TEXT WHEN 'PENDING' THEN 'PLACED' WHEN 'CONFIRMED' THEN 'ACCEPTED' ELSE "status"::TEXT END)::"OrderStatus_new";
DROP TYPE "OrderStatus";
ALTER TYPE "OrderStatus_new" RENAME TO "OrderStatus";
ALTER TABLE "Order" ALTER COLUMN "status" SET DEFAULT 'PLACED';

ALTER TABLE "Cart" ADD COLUMN "restaurantId" TEXT;
CREATE INDEX "Cart_restaurantId_idx" ON "Cart"("restaurantId");
ALTER TABLE "Cart" ADD CONSTRAINT "Cart_restaurantId_fkey"
  FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "Cart_one_active_per_user_key" ON "Cart"("userId") WHERE "status" = 'ACTIVE';

CREATE TABLE "CheckoutConfirmation" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "cartId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "cartHash" TEXT NOT NULL,
  "totalCents" INTEGER NOT NULL,
  "requiresHighValue" BOOLEAN NOT NULL DEFAULT false,
  "highValueTokenHash" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CheckoutConfirmation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CheckoutConfirmation_tokenHash_key" ON "CheckoutConfirmation"("tokenHash");
CREATE INDEX "CheckoutConfirmation_userId_expiresAt_idx" ON "CheckoutConfirmation"("userId", "expiresAt");
CREATE INDEX "CheckoutConfirmation_cartId_idx" ON "CheckoutConfirmation"("cartId");
ALTER TABLE "CheckoutConfirmation" ADD CONSTRAINT "CheckoutConfirmation_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Order"
  ADD COLUMN "restaurantId" TEXT,
  ADD COLUMN "subtotalCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "deliveryFeeCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "deliveryEtaMinutes" INTEGER,
  ADD COLUMN "restaurantNameSnapshot" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "deliveryAddressSnapshot" JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN "placedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "deliveredAt" TIMESTAMP(3);
CREATE INDEX "Order_restaurantId_idx" ON "Order"("restaurantId");
ALTER TABLE "Order" ADD CONSTRAINT "Order_restaurantId_fkey"
  FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE SET NULL ON UPDATE CASCADE;
