import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { OrderStatus, FulfillmentType, PaymentStatus } from "@/lib/generated/prisma/client";

const ALLOWED_STATUSES = ["new", "confirmed", "preparing", "ready", "completed"] as const;
type AllowedStatus = (typeof ALLOWED_STATUSES)[number];

function mapOrder(order: any) {
  return {
    id: order.orderNumber,
    dbId: order.id,
    tenantSlug: order.tenant.slug,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customerEmail: order.customerEmail,
    notes: order.notes,
    total: order.totalCents / 100,
    status: order.status.toLowerCase(),
    paymentStatus: order.paymentStatus.toLowerCase(),
    refundStatus: order.refundStatus ?? null,
    createdAt: order.createdAt,
    items: order.items.map((item: any) => ({
      id: item.id,
      name: item.name,
      price: `$${(item.priceCents / 100).toFixed(2)}`,
      desc: item.desc,
      quantity: item.quantity,
      tenantSlug: order.tenant.slug,
    })),
  };
}


export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    const tenantSlug = request.nextUrl.searchParams.get("tenant");

    if (!session?.user?.email || !session.user.tenantSlug) {
      return NextResponse.json(
        { success: false, message: "Unauthorized" },
        { status: 401 }
      );
    }

    if (!tenantSlug) {
      return NextResponse.json(
        { success: false, message: "Missing tenant" },
        { status: 400 }
      );
    }

    // Prevent an administrator from accessing another restaurant.
    if (session.user.tenantSlug !== tenantSlug) {
      return NextResponse.json(
        { success: false, message: "Access denied" },
        { status: 403 }
      );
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
      return NextResponse.json(
        { success: false, message: "Administrator not authorized" },
        { status: 403 }
      );
    }

    const orders = await prisma.order.findMany({
      where: {
        tenantId: admin.tenantId,
      },
      include: {
        items: true,
        tenant: true,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    const orderIds = orders.map((order) => order.id);

    const refunds = await prisma.refund.findMany({
      where: {
        tenantId: admin.tenantId,
        orderId: { in: orderIds },
      },
      select: {
        orderId: true,
        status: true,
      },
    });

    const refundStatusByOrder = new Map(
      refunds.map((refund) => [
        refund.orderId,
        refund.status.toLowerCase(),
      ])
    );

    return NextResponse.json({
      success: true,
      orders: orders.map((order) => ({
        ...mapOrder(order),
        refundStatus: refundStatusByOrder.get(order.id) ?? null,
      })),
    });
  } catch (error) {
    console.error("GET /api/orders failed:", error);

    return NextResponse.json(
      { success: false, message: "Failed to load orders" },
      { status: 500 }
    );
  }
}


export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    const { tenantSlug, customerName, customerPhone, customerEmail, notes, items } = body;

    if (!tenantSlug || !customerName || !customerPhone || !items?.length) {
      return NextResponse.json(
        { success: false, message: "Missing required order fields" },
        { status: 400 }
      );
    }

    const tenant = await prisma.tenant.findUnique({
      where: { slug: tenantSlug },
    });

    if (!tenant) {
      return NextResponse.json(
        { success: false, message: "Tenant not found" },
        { status: 404 }
      );
    }

    const sanitizedItems = items.map(
      (item: {
        name: string;
        price: string | number;
        desc?: string;
        quantity: number;
      }) => {
        const priceNumber = Number(String(item.price).replace("$", ""));
        const priceCents = Math.round(priceNumber * 100);

        return {
          name: item.name,
          priceCents,
          desc: item.desc || "",
          quantity: Number(item.quantity) || 1,
        };
      }
    );

    const computedSubtotalCents = sanitizedItems.reduce(
      (sum: number, item: { priceCents: number; quantity: number }) =>
        sum + item.priceCents * item.quantity,
      0
    );

    const orderNumber = `ORD-${Date.now()}`;

    const order = await prisma.order.create({
      data: {
        orderNumber,
        tenantId: tenant.id,
        customerName,
        customerPhone,
        customerEmail: customerEmail || null,
        notes: notes || "",
        fulfillmentType: FulfillmentType.PICKUP,
        subtotalCents: computedSubtotalCents,
        deliveryFeeCents: 0,
        gratuityCents: 0,
        taxCents: 0,
        totalCents: computedSubtotalCents,
        paymentStatus: PaymentStatus.PENDING,
        status: OrderStatus.NEW,
        items: {
          create: sanitizedItems,
        },
      },
      include: {
        items: true,
        tenant: true,
      },
    });

    return NextResponse.json({
      success: true,
      order: {
        id: order.orderNumber,
        dbId: order.id,
      },
    });
  } catch (error) {
    console.error("POST /api/orders failed:", error);
    return NextResponse.json(
      { success: false, message: "Failed to create order" },
      { status: 500 }
    );
  }
}


export async function PATCH(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.email || !session.user.tenantSlug) {
      return NextResponse.json(
        { success: false, message: "Unauthorized" },
        { status: 401 }
      );
    }

    const body = await request.json();
    const { id, status, tenantSlug } = body;

    if (
      typeof id !== "string" ||
      !id.trim() ||
      typeof status !== "string" ||
      typeof tenantSlug !== "string" ||
      !tenantSlug.trim()
    ) {
      return NextResponse.json(
        { success: false, message: "Missing or invalid order fields" },
        { status: 400 }
      );
    }

    // An administrator can manage only their own restaurant.
    if (session.user.tenantSlug !== tenantSlug) {
      return NextResponse.json(
        { success: false, message: "Access denied" },
        { status: 403 }
      );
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
      return NextResponse.json(
        { success: false, message: "Administrator not authorized" },
        { status: 403 }
      );
    }

    const normalizedStatus = status.toLowerCase();

    if (!ALLOWED_STATUSES.includes(normalizedStatus as AllowedStatus)) {
      return NextResponse.json(
        { success: false, message: "Invalid status" },
        { status: 400 }
      );
    }

    const prismaStatus =
      normalizedStatus.toUpperCase() as keyof typeof OrderStatus;

    const existing = await prisma.order.findFirst({
      where: {
        orderNumber: id,
        tenantId: admin.tenantId,
      },
      select: {
        id: true,
        paymentStatus: true,
        status: true,
      },
    });

    if (!existing) {
      return NextResponse.json(
        { success: false, message: "Order not found" },
        { status: 404 }
      );
    }
    if (existing.paymentStatus !== PaymentStatus.PAID) {
      return NextResponse.json(
        {
          success: false,
          message: "Order payment is not confirmed. Kitchen status cannot be updated.",
        },
        { status: 409 }
      );
    }
    const allowedTransitions: Partial<Record<OrderStatus, OrderStatus>> = {
      [OrderStatus.NEW]: OrderStatus.CONFIRMED,
      [OrderStatus.CONFIRMED]: OrderStatus.PREPARING,
      [OrderStatus.PREPARING]: OrderStatus.READY,
      [OrderStatus.READY]: OrderStatus.COMPLETED,
    };

    const requestedStatus = OrderStatus[prismaStatus];

    if (allowedTransitions[existing.status] !== requestedStatus) {
      return NextResponse.json(
        {
          success: false,
          message: `Cannot change order from ${existing.status} to ${requestedStatus}`,
        },
        { status: 409 }
      );
    }

    const result = await prisma.order.updateMany({
      where: {
        id: existing.id,
        tenantId: admin.tenantId,
        paymentStatus: PaymentStatus.PAID,
        status: existing.status,
      },
      data: {
        status: requestedStatus,
      },
    });

    if (result.count !== 1) {
      return NextResponse.json(
        {
          success: false,
          message: "Order status changed. Please refresh and try again.",
        },
        { status: 409 }
      );
    }

    return NextResponse.json({
      success: true,
      order: {
        id,
        status: requestedStatus.toLowerCase(),
      },
    });
  } catch (error) {
    console.error("PATCH /api/orders failed:", error);

    return NextResponse.json(
      { success: false, message: "Failed to update order status" },
      { status: 500 }
    );
  }
}
