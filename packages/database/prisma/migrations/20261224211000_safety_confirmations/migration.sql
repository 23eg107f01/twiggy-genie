CREATE TABLE "SafetyConfirmation" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "cartHash" TEXT NOT NULL,
  "totalCents" INTEGER NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SafetyConfirmation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SafetyConfirmation_tokenHash_key" ON "SafetyConfirmation"("tokenHash");
CREATE INDEX "SafetyConfirmation_userId_expiresAt_idx" ON "SafetyConfirmation"("userId", "expiresAt");
CREATE INDEX "SafetyConfirmation_expiresAt_idx" ON "SafetyConfirmation"("expiresAt");
ALTER TABLE "SafetyConfirmation" ADD CONSTRAINT "SafetyConfirmation_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
