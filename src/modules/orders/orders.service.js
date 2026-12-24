import { randomBytes } from "node:crypto";
import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError, isDuplicateKeyError } from "../../lib/api-error.js";
import { assertOwnership } from "../../lib/authz.js";
import { toObjectId } from "../../lib/mongo.js";
import { createFingerprint, createSort, findCursorPage } from "../../lib/pagination.js";
import { toIso } from "../../lib/serialize.js";
import * as checkoutService from "../checkout/checkout.service.js";
import * as paymentsService from "../payments/payments.service.js";

const collection = () => getCollection(COLLECTIONS.orders);
const orderSort = createSort("newest", "createdAt", -1);

export function toOrderDto(doc, { payment = null } = {}) {
  return {
    id: String(doc._id),
    orderNumber: doc.orderNumber,
    buyerUserId: String(doc.buyerUserId),
    items: doc.items.map((item) => ({
      productId: String(item.productId),
      sellerId: String(item.sellerId),
      title: item.titleSnapshot,
      priceMinor: item.priceMinor,
      quantity: item.quantity,
      subtotalMinor: item.subtotalMinor,
      discountMinor: item.discountMinor ?? 0,
      licenseType: item.licenseTypeSnapshot,
      commissionMinor: item.commissionMinor ?? 0,
      sellerEarningsMinor: item.sellerEarningsMinor ?? item.subtotalMinor,
    })),
    currency: doc.currency,
    subtotalMinor: doc.subtotalMinor,
    discountMinor: doc.discountMinor ?? 0,
    discountCode: doc.discountCode ?? null,
    totalMinor: doc.totalMinor,
    status: doc.status,
    paidAt: toIso(doc.paidAt),
    cancelledAt: toIso(doc.cancelledAt),
    cancelReason: doc.cancelReason ?? null,
    payment: payment ? paymentsService.toPaymentDto(payment) : null,
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

function generateOrderNumber() {
  return `PM-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function assertBuyerOwner(order, actor) {
  if (actor.role !== "buyer") {
    throw new ApiError(403, "FORBIDDEN", "You do not have permission to access this order.");
  }
  assertOwnership(actor, order, {
    ownerField: "buyerUserId",
    allowRoles: [],
    message: "You do not have permission to access this order.",
  });
}

/** Loads an order document for ownership middleware (null when it does not exist). */
export async function findOrderDocument(id) {
  return collection().findOne({ _id: id });
}

/**
 * Creates a pending order from server-priced cart lines. Product prices,
 * quantities, seller eligibility, and any discount are recomputed here; client
 * supplied amounts are rejected upstream by strict schemas.
 */
export async function createOrder(actor, input) {
  const buyerId = toObjectId(actor.id);
  const priced = await checkoutService.priceCart(input.items, input.discountCode, {
    claimDiscount: true,
  });

  let keepDiscountClaim = false;
  try {
    const items = priced.lines.map((line) => ({
      productId: line.productId,
      sellerId: line.sellerId,
      titleSnapshot: line.titleSnapshot,
      priceMinor: line.priceMinor,
      quantity: line.quantity,
      subtotalMinor: line.subtotalMinor,
      discountMinor: line.discountMinor,
      licenseTypeSnapshot: line.licenseTypeSnapshot,
      commissionMinor: line.commissionMinor,
      sellerEarningsMinor: line.sellerEarningsMinor,
    }));
    const now = new Date();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const doc = {
        orderNumber: generateOrderNumber(),
        buyerUserId: buyerId,
        items,
        currency: priced.currency,
        subtotalMinor: priced.subtotalMinor,
        discountMinor: priced.discountMinor,
        discountCode: priced.discountCode ?? null,
        totalMinor: priced.totalMinor,
        status: "pending_payment",
        paidAt: null,
        cancelledAt: null,
        cancelReason: null,
        createdAt: now,
        updatedAt: now,
      };

      let insertedId;
      try {
        const result = await collection().insertOne(doc);
        insertedId = result.insertedId;
      } catch (error) {
        if (!isDuplicateKeyError(error) || attempt === 4) {
          throw error;
        }
        continue;
      }

      doc._id = insertedId;
      let payment;
      try {
        payment = await paymentsService.createPendingPayment({
          orderId: insertedId,
          buyerUserId: buyerId,
          amountMinor: priced.totalMinor,
          currency: priced.currency,
        });
      } catch (error) {
        await collection()
          .deleteOne({ _id: insertedId })
          .catch(() => undefined);
        throw error;
      }

      const dto = toOrderDto(doc, { payment });
      keepDiscountClaim = true;
      return dto;
    }

    throw new ApiError(500, "INTERNAL_ERROR", "Could not allocate an order number.");
  } finally {
    if (!keepDiscountClaim) {
      await checkoutService.releaseDiscountClaim(priced.discountCode);
    }
  }
}

export async function listOrders(actor, query) {
  if (actor.role !== "admin" && actor.role !== "buyer") {
    throw new ApiError(403, "FORBIDDEN", "You do not have permission to view orders.");
  }

  const filter = {};
  if (actor.role === "buyer") {
    filter.buyerUserId = toObjectId(actor.id);
  } else if (query.buyerUserId) {
    filter.buyerUserId = toObjectId(query.buyerUserId, "buyerUserId");
  }
  if (query.status) {
    filter.status = query.status;
  }

  const fingerprint = createFingerprint({
    buyerUserId: filter.buyerUserId ? String(filter.buyerUserId) : null,
    status: query.status ?? null,
  });

  const page = await findCursorPage(collection(), {
    filter,
    sort: orderSort,
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint,
    mapDoc: (doc) => doc,
  });

  const payments = await paymentsService.findPaymentsByOrderIds(page.data.map((doc) => doc._id));
  const paymentMap = new Map(payments.map((payment) => [String(payment.orderId), payment]));

  return {
    ...page,
    data: page.data.map((doc) =>
      toOrderDto(doc, { payment: paymentMap.get(String(doc._id)) ?? null }),
    ),
  };
}

export async function getOrderById(actor, id, preloadedOrder = null) {
  const order = preloadedOrder ?? (await findOrderDocument(id));
  if (!order) {
    throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  if (actor.role !== "admin") {
    assertBuyerOwner(order, actor);
  }

  const payment = await paymentsService.findPaymentByOrderId(order._id);
  return toOrderDto(order, { payment });
}

/**
 * Starts or reuses a hosted SSLCommerz payment session for the buyer's pending
 * order. Only the owning buyer may call this; the order amount always comes
 * from the stored snapshot.
 */
export async function payOrder(actor, id, preloadedOrder = null) {
  const order = preloadedOrder ?? (await findOrderDocument(id));
  if (!order) {
    throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  assertBuyerOwner(order, actor);

  if (order.status === "paid") {
    throw new ApiError(409, "ORDER_STATE_CONFLICT", "This order has already been paid.");
  }
  if (order.status !== "pending_payment") {
    throw new ApiError(409, "ORDER_STATE_CONFLICT", "This order can no longer be paid.");
  }

  return paymentsService.initiateOrderPayment({
    order,
    buyer: { name: actor.name, email: actor.email },
  });
}

export async function cancelOrder(actor, id, preloadedOrder = null) {
  const order = preloadedOrder ?? (await findOrderDocument(id));
  if (!order) {
    throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  assertBuyerOwner(order, actor);

  if (order.status !== "pending_payment") {
    throw new ApiError(
      409,
      "ORDER_STATE_CONFLICT",
      "Only orders awaiting payment can be cancelled.",
    );
  }

  const existingPayment = await paymentsService.findPaymentByOrderId(order._id);
  if (existingPayment?.status === "processing") {
    throw new ApiError(
      409,
      "PAYMENT_IN_PROGRESS",
      "A payment session is in progress for this order. Complete or let it expire before cancelling.",
    );
  }
  if (existingPayment?.status === "succeeded") {
    throw new ApiError(409, "ORDER_STATE_CONFLICT", "This order can no longer be cancelled.");
  }

  const now = new Date();
  const updated = await collection().findOneAndUpdate(
    { _id: id, buyerUserId: order.buyerUserId, status: "pending_payment" },
    {
      $set: {
        status: "cancelled",
        cancelledAt: now,
        cancelReason: "Cancelled by buyer",
        updatedAt: now,
      },
    },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(409, "ORDER_STATE_CONFLICT", "The order can no longer be cancelled.");
  }

  const payment = existingPayment
    ? await paymentsService.expirePaymentForCancelledOrder(existingPayment._id)
    : null;
  await paymentsService.expireOpenAttemptsForOrder(order._id);
  if (updated.discountCode) {
    await checkoutService.releaseDiscountClaim(updated.discountCode);
  }

  return toOrderDto(updated, { payment });
}
