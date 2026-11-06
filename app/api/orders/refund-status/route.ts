
import { getServerSession } from "next-auth";
import { NextRequest, NextResponse } from "next/server";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { prisma } from "@/lib/db/prisma";
import { stripe } from "@/lib/stripe";
import { PaymentStatus } from "@/lib/generated/prisma/client";

const errorResponse = (message: string, status: number) =>
  NextResponse.json({ success: false, message }, { status });

export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.email || !session.user.tenantSlug) {
      return errorResponse("Unauthorized", 401);
    }

    const body: unknown = await request.json();

    if (!body || typeof body !== "object") {
      return errorResponse("Invalid request", 400);
    }

    const { id, tenantSlug } = body as Record<string, unknown>;

    if (
      typeof id !== "string" ||
      !id.trim() ||
      typeof tenantSlug !== "string" ||
      !tenantSlug.trim()
    ) {
      return errorResponse("Invalid order information", 400);
    }

    if (session.user.tenantSlug !== tenantSlug) {
      return errorResponse("Access denied", 403);
    }

    const admin = await prisma.adminUser.findFirst({
      where: {
        email: session.user.email,
        isActive: true,
        tenant: {
          slug: tenantSlug,
          isActive: true,
        },
      },
      select: { tenantId: true },
    });

    if (!admin) {
      return errorResponse("Administrator not authorized", 403);
    }

    const order = await prisma.order.findFirst({
      where: {
        orderNumber: id,
        tenantId: admin.tenantId,
      },
      include: { payment: true },
    });

    if (!order?.payment) {
      return errorResponse("Order or payment not found", 404);
    }

    const payment = order.payment;

    if (payment.tenantId !== admin.tenantId) {
      return errorResponse("Payment tenant mismatch", 403);
    }

    const refund = await prisma.refund.findUnique({
      where: { paymentId: payment.id },
    });

    if (
      !refund ||
      refund.tenantId !== admin.tenantId ||
      refund.orderId !== order.id
    ) {
      return errorResponse("Refund record not found", 404);
    }

    if (!payment.stripePaymentIntentId) {
      return errorResponse("PaymentIntent missing", 409);
    }

    // Find the existing Stripe refund.
    // This endpoint never creates a refund.
    let stripeRefundId = refund.stripeRefundId;

    if (!stripeRefundId) {
      const refunds = await stripe.refunds.list({
        payment_intent: payment.stripePaymentIntentId,
        limit: 100,
      });

      const match = refunds.data.find(
        (item) =>
          item.metadata?.refundId === refund.id &&
          item.metadata?.tenantId === refund.tenantId &&
          item.metadata?.orderId === refund.orderId &&
          item.metadata?.paymentId === refund.paymentId
      );

      if (!match) {
        return NextResponse.json(
          {
            success: false,
            refundStatus: refund.status,
            message:
              "No matching Stripe refund found. Manual review required.",
          },
          { status: 409 }
        );
      }

      stripeRefundId = match.id;
    }

    const stripeRefund = await stripe.refunds.retrieve(stripeRefundId);

    const chargeId =
      typeof stripeRefund.charge === "string"
        ? stripeRefund.charge
        : stripeRefund.charge?.id;

    if (!chargeId) {
      return errorResponse("Stripe charge missing", 409);
    }

    const charge = await stripe.charges.retrieve(chargeId);

    const actualPaymentIntentId =
      typeof charge.payment_intent === "string"
        ? charge.payment_intent
        : charge.payment_intent?.id;

    if (
      actualPaymentIntentId !== payment.stripePaymentIntentId ||
      stripeRefund.amount !== refund.amountCents ||
      stripeRefund.metadata?.refundId !== refund.id ||
      stripeRefund.metadata?.tenantId !== refund.tenantId ||
      stripeRefund.metadata?.orderId !== refund.orderId ||
      stripeRefund.metadata?.paymentId !== refund.paymentId
    ) {
      return errorResponse("Stripe refund verification failed", 409);
    }

    const stripeStatus =
      stripeRefund.status === "succeeded"
        ? "SUCCEEDED"
        : stripeRefund.status === "failed" ||
          stripeRefund.status === "canceled"
          ? "FAILED"
          : "PENDING";

    await prisma.$transaction(async (tx) => {
      const updated = await tx.refund.updateMany({
        where: {
          id: refund.id,
          status: { not: "SUCCEEDED" },
          OR: [
            { stripeRefundId: null },
            { stripeRefundId: stripeRefund.id },
          ],
        },
        data: {
          stripeRefundId: stripeRefund.id,
          status: stripeStatus,
        },
      });

      if (updated.count !== 1) {
        const currentRefund = await tx.refund.findUnique({
          where: { id: refund.id },
          select: {
            status: true,
            stripeRefundId: true,
          },
        });

        if (
          currentRefund?.status !== "SUCCEEDED" ||
          currentRefund.stripeRefundId !== stripeRefund.id ||
          stripeStatus !== "SUCCEEDED"
        ) {
          return;
        }
      }

      if (stripeStatus === "SUCCEEDED") {
        await tx.payment.updateMany({
          where: {
            id: payment.id,
            tenantId: admin.tenantId,
            orderId: order.id,
          },
          data: { status: PaymentStatus.REFUNDED },
        });

        await tx.order.updateMany({
          where: {
            id: order.id,
            tenantId: admin.tenantId,
            status: "CANCELED",
          },
          data: { paymentStatus: PaymentStatus.REFUNDED },
        });
      }
    });

    const latestRefund = await prisma.refund.findUnique({
      where: { id: refund.id },
    });

    return NextResponse.json({
      success: true,
      orderNumber: order.orderNumber,
      refundStatus: latestRefund?.status,
      stripeRefundId: latestRefund?.stripeRefundId,
      amountCents: refund.amountCents,
    });
  } catch (error) {
    console.error("Refund reconciliation failed:", error);

    return errorResponse(
      "Unable to verify refund. Manual review required.",
      500
    );
  }
}
