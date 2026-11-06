DROP INDEX IF EXISTS "Refund_paymentId_idx";

CREATE UNIQUE INDEX "Refund_paymentId_key"
ON "Refund"("paymentId");
