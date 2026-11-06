CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "stripeRefundId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Refund_stripeRefundId_key"
ON "Refund"("stripeRefundId");

CREATE UNIQUE INDEX "Refund_idempotencyKey_key"
ON "Refund"("idempotencyKey");

CREATE INDEX "Refund_tenantId_orderId_idx"
ON "Refund"("tenantId", "orderId");

CREATE INDEX "Refund_paymentId_idx"
ON "Refund"("paymentId");
