
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import {
    OrderStatus,
    PaymentStatus,
} from "@/lib/generated/prisma/client";
import { stripe } from "@/lib/stripe";

const response = (message: string, status: number) =>
    NextResponse.json(
        { success: false, message },
        { status }
    );

export async function POST(request: NextRequest) {
    try {
        const session = await getServerSession(authOptions);

        if (!session?.user?.email || !session.user.tenantSlug) {
            return response("Unauthorized", 401);
        }

        let body: unknown;

        try {
            body = await request.json();
        } catch {
            return response("Invalid request body", 400);
        }

        if (!body || typeof body !== "object") {
            return response("Invalid request body", 400);
        }

        const input = body as Record<string, unknown>;
        const id = input.id;
        const tenantSlug = input.tenantSlug;

        if (
            typeof id !== "string" ||
            !id.trim() ||
            typeof tenantSlug !== "string" ||
            !tenantSlug.trim()
        ) {
            return response("Invalid order information", 400);
        }

        if (session.user.tenantSlug !== tenantSlug) {
            return response("Access denied", 403);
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
            select: {
                tenantId: true,
            },
        });

        if (!admin) {
            return response("Administrator not authorized", 403);
        }

        const order = await prisma.order.findFirst({
            where: {
                orderNumber: id,
                tenantId: admin.tenantId,
            },
            include: {
                payment: true,
            },
        });

        if (!order) {
            return response("Order not found", 404);
        }

        const payment = order.payment;

        if (!payment || payment.tenantId !== admin.tenantId) {
            return response("Payment record not found", 409);
        }

        if (
            payment.amountCents !== order.totalCents ||
            payment.amountCents <= 0
        ) {
            return response("Payment amount mismatch", 409);
        }

        // A canceled order may have an interrupted refund.
        // Reuse its existing refund record and idempotency key.
        let refundRecord = await prisma.refund.findUnique({
            where: {
                paymentId: payment.id,
            },
        });

        if (order.status === OrderStatus.CANCELED) {
            if (!refundRecord) {
                return response(
                    "Order canceled without a tracked refund. Manual review required.",
                    409
                );
            }

            if (refundRecord.status === "SUCCEEDED") {
                return NextResponse.json({
                    success: true,
                    orderNumber: order.orderNumber,
                    status: "CANCELED",
                    refundStatus: "SUCCEEDED",
                    message: "Order was already refunded",
                });
            }


            if (
                refundRecord.status === "PENDING" ||
                refundRecord.status === "REQUESTED"
            ) {
                return NextResponse.json(
                    {
                        success: false,
                        orderNumber: order.orderNumber,
                        status: "CANCELED",
                        refundStatus: refundRecord.status,
                        message:
                            "Cancellation has already been requested. Check Stripe refund status before taking further action.",
                    },
                    { status: 409 }
                );
            }

            return response(
                "Existing refund requires manual review",
                409
            );

        } else {
            if (
                order.status !== OrderStatus.NEW &&
                order.status !== OrderStatus.CONFIRMED
            ) {
                return response("Order can no longer be canceled", 409);
            }

            if (
                order.paymentStatus !== PaymentStatus.PAID ||
                payment.status !== PaymentStatus.PAID
            ) {
                return response(
                    "Payment is not confirmed. Pending-payment cancellation is not enabled yet.",
                    409
                );
            }

            if (!payment.stripePaymentIntentId) {
                return response(
                    "Stripe PaymentIntent missing. Manual review required.",
                    409
                );
            }

            if (refundRecord) {
                return response(
                    "Existing refund record requires review",
                    409
                );
            }

            // Reserve cancellation and refund together.
            // If the kitchen changes the order first, the transaction fails.
            try {
                refundRecord = await prisma.$transaction(async (tx) => {
                    const reserved = await tx.order.updateMany({
                        where: {
                            id: order.id,
                            tenantId: admin.tenantId,
                            status: order.status,
                            paymentStatus: PaymentStatus.PAID,
                        },
                        data: {
                            status: OrderStatus.CANCELED,
                        },
                    });

                    if (reserved.count !== 1) {
                        throw new Error("ORDER_CHANGED");
                    }

                    return tx.refund.create({
                        data: {
                            tenantId: admin.tenantId,
                            orderId: order.id,
                            paymentId: payment.id,
                            amountCents: payment.amountCents,
                            status: "REQUESTED",
                            reason: "Manager canceled order",
                            idempotencyKey: `resto-full-refund-${payment.id}`,
                        },
                    });
                });
            } catch (error) {
                if (
                    error instanceof Error &&
                    error.message === "ORDER_CHANGED"
                ) {
                    return response(
                        "Order changed. Please refresh and try again.",
                        409
                    );
                }

                // Includes unique constraint conflicts from concurrent requests.
                console.error("Cancellation reservation failed:", error);

                return response(
                    "Unable to reserve cancellation. Refresh and try again.",
                    409
                );
            }
        }

        if (!refundRecord) {
            return response("Refund record unavailable", 500);
        }

        if (!payment.stripePaymentIntentId) {
            return response(
                "Stripe PaymentIntent missing. Manual review required.",
                409
            );
        }

        // Only REQUESTED refunds can reach this point.
        // Stripe idempotency prevents a duplicate refund when retried.
        let stripeRefund;

        try {
            stripeRefund = await stripe.refunds.create(
                {
                    payment_intent: payment.stripePaymentIntentId,
                    amount: refundRecord.amountCents,
                    reason: "requested_by_customer",
                    reverse_transfer: true,
                    refund_application_fee: true,
                    metadata: {
                        tenantId: admin.tenantId,
                        orderId: order.id,
                        paymentId: payment.id,
                        refundId: refundRecord.id,
                    },
                },
                {
                    idempotencyKey: refundRecord.idempotencyKey,
                }
            );
        } catch (error) {
            console.error(
                "Stripe refund request failed or returned an uncertain result:",
                error
            );

            // Keep REQUESTED for reconciliation.
            // Do not assume Stripe failed to create the refund.
            return NextResponse.json(
                {
                    success: false,
                    orderNumber: order.orderNumber,
                    status: "CANCELED",
                    refundStatus: "REQUESTED",
                    message:
                        "Cancellation reserved, but refund confirmation is unavailable. Check Stripe before retrying.",
                },
                { status: 502 }
            );
        }

        const refundStatus =
            stripeRefund.status === "succeeded"
                ? "SUCCEEDED"
                : stripeRefund.status === "failed" ||
                    stripeRefund.status === "canceled"
                    ? "FAILED"
                    : "PENDING";


        // Persist Stripe's result.
        // Never overwrite a refund already marked successful by the webhook.
        await prisma.$transaction(async (tx) => {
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
                    status: refundStatus,
                },
            });

            if (updated.count !== 1) {
                const currentRefund = await tx.refund.findUnique({
                    where: { id: refundRecord.id },
                    select: {
                        status: true,
                        stripeRefundId: true,
                    },
                });

                if (
                    currentRefund?.status !== "SUCCEEDED" ||
                    currentRefund.stripeRefundId !== stripeRefund.id ||
                    refundStatus !== "SUCCEEDED"
                ) {
                    return;
                }
            }

            if (refundStatus === "SUCCEEDED") {
                await tx.payment.update({
                    where: {
                        id: payment.id,
                    },
                    data: {
                        status: PaymentStatus.REFUNDED,
                    },
                });

                await tx.order.updateMany({
                    where: {
                        id: order.id,
                        tenantId: admin.tenantId,
                        status: OrderStatus.CANCELED,
                    },
                    data: {
                        paymentStatus: PaymentStatus.REFUNDED,
                    },
                });
            }
        });


        const latestRefund = await prisma.refund.findUnique({
            where: {
                id: refundRecord.id,
            },
        });

        const finalRefundStatus = latestRefund?.status ?? refundStatus;

        return NextResponse.json({
            success: true,
            orderNumber: order.orderNumber,
            status: "CANCELED",
            refundStatus: finalRefundStatus,
            stripeRefundId: latestRefund?.stripeRefundId ?? stripeRefund.id,
            amountCents: stripeRefund.amount,
            message:
                finalRefundStatus === "SUCCEEDED"
                    ? "Order canceled and full refund succeeded"
                    : "Order canceled. Refund requires follow-up.",
        });
    } catch (error) {
        console.error("POST /api/orders/cancel failed:", error);

        return response(
            "Cancellation processing failed. Check order and refund status before retrying.",
            500
        );
    }
}
