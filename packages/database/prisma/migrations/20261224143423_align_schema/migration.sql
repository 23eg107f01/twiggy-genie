-- RenameForeignKey
ALTER TABLE "Order" RENAME CONSTRAINT "Order_addressOwner_fkey" TO "Order_userId_addressId_fkey";

-- RenameForeignKey
ALTER TABLE "UserProfile" RENAME CONSTRAINT "UserProfile_deliveryAddressOwner_fkey" TO "UserProfile_userId_deliveryAddressId_fkey";
