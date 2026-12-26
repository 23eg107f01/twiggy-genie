-- DropIndex
DROP INDEX "Order_restaurantId_idx";

-- AlterTable
ALTER TABLE "CheckoutConfirmation" ALTER COLUMN "addressId" DROP DEFAULT,
ALTER COLUMN "addressHash" DROP DEFAULT;
