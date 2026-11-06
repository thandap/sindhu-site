
import { NextResponse } from "next/server";
import Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/db/prisma";
import {  OrderStatus, PaymentStatus,} from "@/lib/generated/prisma/client";

type PaymentOutcome = "PAID" | "FAILED";

type PaymentReference = {
  tenantId: string;
  orderId: string;
  paymentId: string;
  sessionId?: string;
  paymentIntentId?: string;
  amountCents?: number | null;
  currency?: string | null;
  clientReferenceId?: string | null;
};

async function updatePayment(
  ref: PaymentReference,
  outcome: PaymentOutcome,
  payload: Stripe.Event.Data.Object
) {
  const {
    tenantId,
    orderId,
    paymentId,
    sessionId,
    paymentIntentId,
    amountCents,
    currency,
    clientReferenceId,
  } = ref;

  if (!tenantId || !orderId || !paymentId) {
    throw new Error("Missing required Stripe payment metadata");
  }

  await prisma.$transaction(async (tx) => {
    const [order, payment] = await Promise.all([
      tx.order.findUnique({ where: { id: orderId } }),
      tx.payment.findUnique({ where: { id: paymentId } }),
    ]);

    if (
      !order ||
      !payment ||
      order.tenantId !== tenantId ||
      payment.tenantId !== tenantId ||
      payment.orderId !== order.id
    ) {
      throw new Error("Stripe tenant/order/payment mismatch");
    }

    if (
      sessionId &&
      (order.stripeSessionId !== sessionId ||
        payment.stripeSessionId !== sessionId)
    ) {
      throw new Error("Stripe session mismatch");
    }

    if (
      clientReferenceId !== undefined &&
      clientReferenceId !== order.id
    ) {
      throw new Error("Stripe client reference mismatch");
    }

    if (
      paymentIntentId &&
      ((order.stripePaymentIntentId &&
        order.stripePaymentIntentId !== paymentIntentId) ||
        (payment.stripePaymentIntentId &&
          payment.stripePaymentIntentId !== paymentIntentId))
    ) {
      throw new Error("Stripe PaymentIntent mismatch");
    }

    if (
      amountCents != null &&
      (amountCents !== order.totalCents ||
        amountCents !== payment.amountCents)
    ) {
      throw new Error("Stripe payment amount mismatch");
    }

    if (
      currency &&
      currency.toLowerCase() !== payment.currency.toLowerCase()
    ) {
      throw new Error("Stripe currency mismatch");
    }

 // A canceled order must never be reactivated by a delayed
// Stripe payment confirmation or failure event.
if (
  order.status === OrderStatus.CANCELED ||
  order.paymentStatus === PaymentStatus.REFUNDED ||
  order.paymentStatus === PaymentStatus.CANCELED ||
  payment.status === PaymentStatus.REFUNDED ||
  payment.status === PaymentStatus.CANCELED
) {
  return;
}

    // A late failure must never overwrite a successful payment.
    if (
      outcome === "FAILED" &&
      (order.paymentStatus === PaymentStatus.PAID ||
        payment.status === PaymentStatus.PAID)
    ) {
      return;
    }

    const nextStatus =
      outcome === "PAID"
        ? PaymentStatus.PAID
        : PaymentStatus.FAILED;

    await tx.order.update({
      where: { id: order.id },
      data: {
        paymentStatus: nextStatus,
        ...(sessionId ? { stripeSessionId: sessionId } : {}),
        ...(paymentIntentId
          ? { stripePaymentIntentId: paymentIntentId }
          : {}),
      },
    });

    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: nextStatus,
        ...(sessionId ? { stripeSessionId: sessionId } : {}),
        ...(paymentIntentId
          ? { stripePaymentIntentId: paymentIntentId }
          : {}),
        rawPayload: payload as any,
      },
    });
  });
}

function getSessionReference(
  session: Stripe.Checkout.Session
): PaymentReference {
  return {
    tenantId: session.metadata?.tenantId ?? "",
    orderId: session.metadata?.orderId ?? "",
    paymentId: session.metadata?.paymentId ?? "",
    sessionId: session.id,
    paymentIntentId:
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id ?? undefined,
    amountCents: session.amount_total,
    currency: session.currency,
    clientReferenceId: session.client_reference_id,
  };
}


async function updateRefund(stripeRefund: Stripe.Refund) {

  // Resolve the original PaymentIntent when Stripe omits it
  // from the refund payload.
  let refundPaymentIntentId =
    typeof stripeRefund.payment_intent === "string"
      ? stripeRefund.payment_intent
      : stripeRefund.payment_intent?.id ?? null;

  if (!refundPaymentIntentId) {
    const chargeId =
      typeof stripeRefund.charge === "string"
        ? stripeRefund.charge
        : stripeRefund.charge?.id;

    if (!chargeId) {
      throw new Error("Refund has no associated Stripe charge");
    }

    const charge = await stripe.charges.retrieve(chargeId);

    refundPaymentIntentId =
      typeof charge.payment_intent === "string"
        ? charge.payment_intent
        : charge.payment_intent?.id ?? null;
  }

  if (!refundPaymentIntentId) {
    throw new Error("Unable to verify refund PaymentIntent");
  }

  const refundRecord = await prisma.refund.findFirst({
    where: {
      OR: [
        { stripeRefundId: stripeRefund.id },
        ...(stripeRefund.metadata?.refundId
          ? [{ id: stripeRefund.metadata.refundId }]
          : []),
      ],
    },
  });

  if (!refundRecord) {
    console.warn("Unrecognized Stripe refund:", stripeRefund.id);
    return;
  }

  await prisma.$transaction(async (tx) => {
    const currentRefund = await tx.refund.findUnique({
      where: { id: refundRecord.id },
    });

    if (!currentRefund) {
      throw new Error("Refund record not found");
    }

    const [payment, order] = await Promise.all([
      tx.payment.findUnique({
        where: { id: refundRecord.paymentId },
      }),
      tx.order.findUnique({
        where: { id: refundRecord.orderId },
      }),
    ]);


    const refundMetadata = stripeRefund.metadata ?? {};

    if (
      (refundMetadata.refundId &&
        refundMetadata.refundId !== refundRecord.id) ||
      (refundMetadata.tenantId &&
        refundMetadata.tenantId !== refundRecord.tenantId) ||
      (refundMetadata.orderId &&
        refundMetadata.orderId !== refundRecord.orderId) ||
      (refundMetadata.paymentId &&
        refundMetadata.paymentId !== refundRecord.paymentId)
    ) {
      throw new Error("Stripe refund metadata mismatch");
    }

    if (
      !payment ||
      !order ||
      payment.tenantId !== refundRecord.tenantId ||
      order.tenantId !== refundRecord.tenantId ||
      payment.orderId !== order.id ||
      stripeRefund.amount !== refundRecord.amountCents ||
      (refundRecord.stripeRefundId &&
        refundRecord.stripeRefundId !== stripeRefund.id) ||
      (!payment.stripePaymentIntentId ||
        refundPaymentIntentId !== payment.stripePaymentIntentId)
    ) {
      throw new Error("Stripe refund validation mismatch");
    }


    // Stripe events can arrive out of order.
    // Never downgrade a refund already recorded as successful.
    if (currentRefund.status === "SUCCEEDED") {
      return;
    }

    const status =
      stripeRefund.status === "succeeded"
        ? "SUCCEEDED"
        : stripeRefund.status === "failed" ||
          stripeRefund.status === "canceled"
          ? "FAILED"
          : "PENDING";

    const updated = await tx.refund.updateMany({
      where: {
        id: refundRecord.id,
        status: {
          not: "SUCCEEDED",
        },
        OR: [
          { stripeRefundId: null },
          { stripeRefundId: stripeRefund.id },
        ],
      },
      data: {
        stripeRefundId: stripeRefund.id,
        status,
      },
    });

    if (updated.count !== 1) {
      return;
    }

    if (status === "SUCCEEDED") {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: PaymentStatus.REFUNDED },
      });

      await tx.order.update({
        where: { id: order.id },
        data: { paymentStatus: PaymentStatus.REFUNDED },
      });
    }
  });
}


export async function POST(request: Request) {
  const body = await request.text();
  const signature = request.headers.get("stripe-signature");
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!signature || !webhookSecret) {
    return NextResponse.json(
      { error: "Missing webhook signature or secret" },
      { status: 400 }
    );
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      webhookSecret
    );
  } catch (error) {
    console.error("Stripe signature verification failed:", error);

    return NextResponse.json(
      { error: "Invalid webhook signature" },
      { status: 400 }
    );
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const session =
          event.data.object as Stripe.Checkout.Session;

        if (session.payment_status !== "paid") {
          console.log(
            "Checkout payment not yet paid:",
            session.id,
            session.payment_status
          );
          break;
        }

        await updatePayment(
          getSessionReference(session),
          "PAID",
          session
        );

        break;
      }

      case "checkout.session.async_payment_failed": {
        const session =
          event.data.object as Stripe.Checkout.Session;

        await updatePayment(
          getSessionReference(session),
          "FAILED",
          session
        );

        break;
      }

      case "payment_intent.payment_failed": {
        const intent =
          event.data.object as Stripe.PaymentIntent;

        await updatePayment(
          {
            tenantId: intent.metadata?.tenantId ?? "",
            orderId: intent.metadata?.orderId ?? "",
            paymentId: intent.metadata?.paymentId ?? "",
            paymentIntentId: intent.id,
            amountCents: intent.amount,
            currency: intent.currency,
          },
          "FAILED",
          intent
        );

        break;
      }
      case "charge.refund.updated": {
        const eventRefund = event.data.object as Stripe.Refund;

        // Retrieve the current state instead of relying on an
        // event that may have arrived out of order.
        const currentRefund = await stripe.refunds.retrieve(
          eventRefund.id
        );

        await updateRefund(currentRefund);
        break;
      }

      case "charge.refunded": {
        const charge = event.data.object as Stripe.Charge;

        // A charge can have multiple refunds.
        // Retrieve the current refund records from Stripe.
        const refunds = await stripe.refunds.list({
          charge: charge.id,
          limit: 100,
        });

        for (const refund of refunds.data) {
          await updateRefund(refund);
        }

        break;
      }

      default:
        console.log("Stripe event ignored:", event.type);
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error("Stripe webhook processing failed:", error);

    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 }
    );
  }
}
