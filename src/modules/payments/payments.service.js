import { randomBytes } from "node:crypto";
import { getCollection } from "../../config/database.js";
import { env } from "../../config/env.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError, isDuplicateKeyError } from "../../lib/api-error.js";
import { majorToMinor } from "../../lib/money.js";
import { escapeRegex, toObjectId } from "../../lib/mongo.js";
import { createFingerprint, createSort, findCursorPage } from "../../lib/pagination.js";
import { toIso } from "../../lib/serialize.js";
import * as entitlementsService from "./entitlements.service.js";
import {
  PaymentGatewayError,
  assertSslcommerzConfigured,
  initiateHostedPayment,
  validateTransaction,
} from "./sslcommerz.client.js";

const PROVIDER = "sslcommerz";
const SESSION_TTL_MS = 30 * 60 * 1000;
const WAIT_POLL_MS = 25;
const WAIT_MAX_POLLS = 80;

const collection = () => getCollection(COLLECTIONS.payments);
const attemptsCollection = () => getCollection(COLLECTIONS.paymentAttempts);
const ordersCollection = () => getCollection(COLLECTIONS.orders);
const productsCollection = () => getCollection(COLLECTIONS.products);
const usersCollection = () => getCollection(COLLECTIONS.users);
const paymentSort = createSort("newest", "createdAt", -1);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function toPaymentDto(doc) {
  return {
    id: String(doc._id),
    orderId: String(doc.orderId),
    provider: doc.provider,
    status: doc.status,
    amountMinor: doc.amountMinor,
    currency: doc.currency,
    failureCode: doc.failureCode ?? null,
    paidAt: toIso(doc.paidAt),
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

export async function createPendingPayment({ orderId, buyerUserId, amountMinor, currency }) {
  const now = new Date();
  const doc = {
    orderId,
    buyerUserId,
    provider: PROVIDER,
    providerReference: null,
    gatewayTransactionId: null,
    gatewayValidationId: null,
    amountMinor,
    currency,
    status: "pending",
    failureCode: null,
    paidAt: null,
    createdAt: now,
    updatedAt: now,
  };

  const result = await collection().insertOne(doc);
  return { ...doc, _id: result.insertedId };
}

export async function findPaymentByOrderId(orderId) {
  return collection().findOne({ orderId });
}

export async function findPaymentsByOrderIds(orderIds) {
  if (orderIds.length === 0) {
    return [];
  }

  return collection()
    .find({ orderId: { $in: orderIds } })
    .toArray();
}

export function paymentStateConflict() {
  return new ApiError(
    409,
    "PAYMENT_STATE_CONFLICT",
    "The payment is not in a state that allows this operation.",
  );
}

function orderConflict(message = "This order can no longer be paid.") {
  return new ApiError(409, "ORDER_STATE_CONFLICT", message);
}

function invalidCallback() {
  return new ApiError(400, "INVALID_CALLBACK", "The payment callback is invalid.");
}

function paymentInitiationFailed() {
  return new ApiError(
    502,
    "PAYMENT_INITIATION_FAILED",
    "Could not start the payment session. Please try again.",
  );
}

function generateTranId() {
  return `pm_${Date.now().toString(36)}${randomBytes(6).toString("hex")}`;
}

function buildSessionResponse(order, attempt, payment, reused) {
  return {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    provider: PROVIDER,
    paymentStatus: payment.status,
    tranId: attempt.tranId,
    gatewayUrl: attempt.gatewayUrl,
    expiresAt: toIso(attempt.expiresAt),
    reused,
  };
}

function callbackUrls() {
  const base = `${env.SERVER_URL}/api/v1/payments/sslcommerz`;
  return {
    successUrl: `${base}/callback/success`,
    failUrl: `${base}/callback/fail`,
    cancelUrl: `${base}/callback/cancel`,
    ipnUrl: `${base}/ipn`,
  };
}

async function insertInitiatingAttempt(baseFields) {
  for (let tries = 0; tries < 5; tries += 1) {
    const now = new Date();
    const attempt = {
      ...baseFields,
      provider: PROVIDER,
      tranId: generateTranId(),
      status: "initiating",
      sessionKey: null,
      gatewayUrl: null,
      gatewayTransactionId: null,
      gatewayValidationId: null,
      verificationResult: "not_checked",
      verificationAttempts: 0,
      failureCode: null,
      verifiedAt: null,
      completedAt: null,
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      const result = await attemptsCollection().insertOne(attempt);
      return { ...attempt, _id: result.insertedId };
    } catch (error) {
      if (!isDuplicateKeyError(error) || tries === 4) {
        throw error;
      }
    }
  }
  throw new ApiError(500, "INTERNAL_ERROR", "Could not allocate a payment reference.");
}

/**
 * Starts (or idempotently reuses) a hosted SSLCommerz session for a pending
 * order payment. Payment status is claimed atomically so concurrent calls can
 * never create two active gateway sessions for the same payment.
 */
export async function initiateOrderPayment({ order, buyer }) {
  assertSslcommerzConfigured();

  for (let step = 0; step < 12; step += 1) {
    const payment = await findPaymentByOrderId(order._id);
    if (!payment) {
      throw paymentStateConflict();
    }
    if (payment.status === "succeeded") {
      throw orderConflict("This order has already been paid.");
    }

    if (payment.status === "processing") {
      const attempt = payment.providerReference
        ? await attemptsCollection().findOne({ tranId: payment.providerReference })
        : null;
      const now = new Date();

      if (
        attempt &&
        attempt.status === "pending" &&
        attempt.gatewayUrl &&
        (!attempt.expiresAt || attempt.expiresAt > now)
      ) {
        return buildSessionResponse(order, attempt, payment, true);
      }

      if (attempt && attempt.status === "initiating") {
        // Another request is calling the gateway right now; wait briefly and reuse its session.
        for (let poll = 0; poll < WAIT_MAX_POLLS; poll += 1) {
          await delay(WAIT_POLL_MS);
          const [latestAttempt, latestPayment, latestOrder] = await Promise.all([
            attemptsCollection().findOne({ tranId: attempt.tranId }),
            findPaymentByOrderId(order._id),
            ordersCollection().findOne({ _id: order._id }),
          ]);
          if (latestOrder?.status === "paid" || latestPayment?.status === "succeeded") {
            throw orderConflict("This order has already been paid.");
          }
          if (
            latestPayment?.status === "processing" &&
            latestAttempt?.status === "pending" &&
            latestAttempt.gatewayUrl
          ) {
            return buildSessionResponse(order, latestAttempt, latestPayment, true);
          }
          if (latestPayment?.status !== "processing" || latestAttempt?.status !== "initiating") {
            break;
          }
        }
        continue;
      }

      if (attempt && attempt.status === "pending") {
        // Hosted session expired without a terminal callback; allow a fresh attempt.
        const expiredAt = new Date();
        await attemptsCollection().updateOne(
          { _id: attempt._id, status: "pending" },
          {
            $set: {
              status: "expired",
              failureCode: "session_expired",
              completedAt: expiredAt,
              updatedAt: expiredAt,
            },
          },
        );
        await collection().updateOne(
          { _id: payment._id, status: "processing", providerReference: attempt.tranId },
          {
            $set: {
              status: "expired",
              providerReference: null,
              failureCode: "session_expired",
              updatedAt: expiredAt,
            },
          },
        );
        continue;
      }

      if (attempt && (attempt.status === "succeeded" || attempt.status === "duplicate")) {
        throw paymentStateConflict();
      }

      // Processing without a usable attempt (failed/expired/cancelled/orphaned): release the claim.
      const releasedAt = new Date();
      await collection().updateOne(
        {
          _id: payment._id,
          status: "processing",
          providerReference: payment.providerReference,
        },
        {
          $set: {
            status: "expired",
            providerReference: null,
            failureCode: "session_expired",
            updatedAt: releasedAt,
          },
        },
      );
      continue;
    }

    const currentOrder = await ordersCollection().findOne({ _id: order._id });
    if (!currentOrder || currentOrder.status !== "pending_payment") {
      throw orderConflict();
    }
    if (
      payment.amountMinor !== currentOrder.totalMinor ||
      payment.currency !== currentOrder.currency
    ) {
      throw paymentStateConflict();
    }

    const attempt = await insertInitiatingAttempt({
      orderId: order._id,
      paymentId: payment._id,
      buyerUserId: payment.buyerUserId,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
    });

    const claimTime = new Date();
    const claimed = await collection().findOneAndUpdate(
      {
        _id: payment._id,
        status: { $in: ["pending", "failed", "expired"] },
      },
      {
        $set: {
          status: "processing",
          providerReference: attempt.tranId,
          failureCode: null,
          updatedAt: claimTime,
        },
      },
      { returnDocument: "after" },
    );

    if (!claimed) {
      await attemptsCollection()
        .deleteOne({ _id: attempt._id, status: "initiating" })
        .catch(() => undefined);
      continue;
    }

    // The order may have been cancelled right before the payment claim landed.
    const stillPayable = await ordersCollection().findOne({
      _id: order._id,
      status: "pending_payment",
    });
    if (!stillPayable) {
      const releasedAt = new Date();
      await attemptsCollection().updateOne(
        { _id: attempt._id, status: "initiating" },
        {
          $set: {
            status: "init_failed",
            failureCode: "order_not_payable",
            completedAt: releasedAt,
            updatedAt: releasedAt,
          },
        },
      );
      await collection().updateOne(
        { _id: payment._id, status: "processing", providerReference: attempt.tranId },
        {
          $set: {
            status: "failed",
            providerReference: null,
            failureCode: "order_not_payable",
            updatedAt: releasedAt,
          },
        },
      );
      throw orderConflict();
    }

    const urls = callbackUrls();
    let session;
    try {
      session = await initiateHostedPayment({
        tranId: attempt.tranId,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        order: currentOrder,
        buyer,
        itemCount: (currentOrder.items ?? []).reduce((sum, item) => sum + item.quantity, 0),
        ...urls,
      });
    } catch (error) {
      const failedAt = new Date();
      await attemptsCollection().updateOne(
        { _id: attempt._id, status: "initiating" },
        {
          $set: {
            status: "init_failed",
            verificationResult: "not_checked",
            failureCode: "initiation_failed",
            completedAt: failedAt,
            updatedAt: failedAt,
          },
        },
      );
      await collection().updateOne(
        { _id: payment._id, status: "processing", providerReference: attempt.tranId },
        {
          $set: {
            status: "failed",
            providerReference: null,
            failureCode: "initiation_failed",
            updatedAt: failedAt,
          },
        },
      );
      if (error instanceof PaymentGatewayError) {
        throw paymentInitiationFailed();
      }
      throw paymentInitiationFailed();
    }

    const readyAt = new Date();
    const expiresAt = new Date(readyAt.getTime() + SESSION_TTL_MS);
    const activeAttempt = await attemptsCollection().findOneAndUpdate(
      { _id: attempt._id, status: "initiating" },
      {
        $set: {
          status: "pending",
          sessionKey: session.sessionKey,
          gatewayUrl: session.gatewayUrl,
          expiresAt,
          verificationResult: "not_checked",
          failureCode: null,
          updatedAt: readyAt,
        },
      },
      { returnDocument: "after" },
    );
    const processingPayment = await collection().findOneAndUpdate(
      { _id: payment._id, status: "processing", providerReference: attempt.tranId },
      { $set: { failureCode: null, updatedAt: readyAt } },
      { returnDocument: "after" },
    );

    if (!activeAttempt || !processingPayment) {
      throw paymentStateConflict();
    }

    return buildSessionResponse(order, activeAttempt, processingPayment, false);
  }

  throw new ApiError(
    409,
    "PAYMENT_IN_PROGRESS",
    "A payment session is already being prepared for this order.",
  );
}

/** Marks a payment expired when its order is cancelled (never overrides succeeded/processing). */
export async function expirePaymentForCancelledOrder(paymentId) {
  const now = new Date();
  await collection().updateOne(
    { _id: paymentId, status: { $in: ["pending", "failed", "expired"] } },
    {
      $set: {
        status: "expired",
        providerReference: null,
        failureCode: "order_cancelled",
        updatedAt: now,
      },
    },
  );
  return collection().findOne({ _id: paymentId });
}

/** Expires any still-open hosted sessions for a cancelled order. */
export async function expireOpenAttemptsForOrder(orderId) {
  const now = new Date();
  await attemptsCollection().updateMany(
    { orderId, status: "pending", expiresAt: { $gt: now } },
    {
      $set: {
        status: "expired",
        failureCode: "order_cancelled",
        completedAt: now,
        updatedAt: now,
      },
    },
  );
}

function normalizeCallbackPayload(input) {
  const body = input && typeof input === "object" ? input : {};
  const pick = (value, maxLength = 160) => {
    if (typeof value !== "string" && typeof value !== "number") {
      return null;
    }
    const text = String(value).trim();
    return text ? text.slice(0, maxLength) : null;
  };
  return {
    tranId: pick(body.tran_id, 128),
    valId: pick(body.val_id, 128),
    status: pick(body.status, 64),
    amount: body.amount ?? null,
    currency: pick(body.currency, 16),
  };
}

async function markAttemptDuplicate(attempt, { gatewayTransactionId, gatewayValidationId }, now) {
  await attemptsCollection().updateOne(
    { _id: attempt._id, status: { $nin: ["succeeded"] } },
    {
      $inc: { verificationAttempts: 1 },
      $set: {
        status: "duplicate",
        verificationResult: "duplicate",
        failureCode: "duplicate_payment",
        gatewayTransactionId: gatewayTransactionId ?? null,
        gatewayValidationId: gatewayValidationId ?? null,
        verifiedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    },
  );
}

async function verifyAndSettleAttempt(attempt, { valId }) {
  if (attempt.status === "succeeded" || attempt.status === "duplicate") {
    const order = await ordersCollection().findOne({ _id: attempt.orderId });
    if (order?.status === "paid") {
      return { outcome: "duplicate", orderId: String(attempt.orderId), orderPaid: true };
    }
  }

  const [payment, order] = await Promise.all([
    collection().findOne({ _id: attempt.paymentId, orderId: attempt.orderId }),
    ordersCollection().findOne({ _id: attempt.orderId }),
  ]);
  if (!payment || !order) {
    return {
      outcome: "invalid",
      failureCode: "reference_mismatch",
      orderId: String(attempt.orderId),
      orderPaid: false,
    };
  }

  let validation;
  try {
    validation = await validateTransaction({ valId, tranId: attempt.tranId });
  } catch (error) {
    if (error instanceof PaymentGatewayError || error instanceof ApiError) {
      const now = new Date();
      await attemptsCollection().updateOne(
        { _id: attempt._id },
        {
          $inc: { verificationAttempts: 1 },
          $set: {
            verificationResult: "unavailable",
            failureCode: "gateway_unavailable",
            updatedAt: now,
          },
        },
      );
      return {
        outcome: "unavailable",
        failureCode: "gateway_unavailable",
        orderId: String(attempt.orderId),
        orderPaid: false,
      };
    }
    throw error;
  }

  const statusUpper = validation.status.toUpperCase();
  const validationAmountMinor = majorToMinor(validation.amount);
  const validationCurrency = validation.currency.toUpperCase();
  const expectedCurrency = attempt.currency.toUpperCase();

  let failureCode = null;
  if (statusUpper !== "VALID" && statusUpper !== "VALIDATED") {
    failureCode = "invalid_status";
  } else if (validation.tranId !== attempt.tranId || validation.valId !== valId) {
    failureCode = "reference_mismatch";
  } else if (
    validationAmountMinor === null ||
    validationAmountMinor !== attempt.amountMinor ||
    validationAmountMinor !== payment.amountMinor
  ) {
    failureCode = "amount_mismatch";
  } else if (
    validationCurrency !== expectedCurrency ||
    validationCurrency !== payment.currency.toUpperCase() ||
    payment.amountMinor !== order.totalMinor ||
    payment.currency !== order.currency
  ) {
    failureCode = "currency_mismatch";
  }
  if (
    !failureCode &&
    (attempt.amountMinor !== payment.amountMinor || payment.amountMinor !== order.totalMinor)
  ) {
    failureCode = "amount_mismatch";
  }

  const gatewayTransactionId = validation.bankTranId ?? null;
  const gatewayValidationId = validation.valId || valId;
  const now = new Date();

  if (failureCode) {
    await attemptsCollection().updateOne(
      { _id: attempt._id, status: { $nin: ["succeeded"] } },
      {
        $inc: { verificationAttempts: 1 },
        $set: {
          status: "failed",
          verificationResult: "invalid",
          failureCode,
          gatewayTransactionId,
          gatewayValidationId,
          verifiedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    );
    await collection().updateOne(
      { _id: payment._id, status: "processing", providerReference: attempt.tranId },
      { $set: { status: "failed", failureCode, updatedAt: now } },
    );
    return {
      outcome: "invalid",
      failureCode,
      orderId: String(attempt.orderId),
      orderPaid: false,
    };
  }

  const [freshOrder, freshPayment] = await Promise.all([
    ordersCollection().findOne({ _id: attempt.orderId }),
    collection().findOne({ _id: attempt.paymentId }),
  ]);

  if (freshOrder?.status === "paid" || freshPayment?.status === "succeeded") {
    await markAttemptDuplicate(attempt, { gatewayTransactionId, gatewayValidationId }, now);
    return { outcome: "duplicate", orderId: String(attempt.orderId), orderPaid: true };
  }

  if (!freshOrder || freshOrder.status !== "pending_payment") {
    await attemptsCollection().updateOne(
      { _id: attempt._id, status: { $nin: ["succeeded"] } },
      {
        $inc: { verificationAttempts: 1 },
        $set: {
          status: "failed",
          verificationResult: "valid",
          failureCode: "order_not_payable",
          gatewayTransactionId,
          gatewayValidationId,
          verifiedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    );
    return {
      outcome: "invalid",
      failureCode: "order_not_payable",
      orderId: String(attempt.orderId),
      orderPaid: false,
    };
  }

  // Atomic fulfilment gate: only the callback that claims pending_payment -> paid settles.
  const claimedOrder = await ordersCollection().findOneAndUpdate(
    {
      _id: attempt.orderId,
      buyerUserId: attempt.buyerUserId,
      status: "pending_payment",
    },
    { $set: { status: "paid", paidAt: now, updatedAt: now } },
    { returnDocument: "after" },
  );

  if (!claimedOrder) {
    const latestOrder = await ordersCollection().findOne({ _id: attempt.orderId });
    if (latestOrder?.status === "paid") {
      await markAttemptDuplicate(attempt, { gatewayTransactionId, gatewayValidationId }, now);
      return { outcome: "duplicate", orderId: String(attempt.orderId), orderPaid: true };
    }
    await attemptsCollection().updateOne(
      { _id: attempt._id, status: { $nin: ["succeeded"] } },
      {
        $inc: { verificationAttempts: 1 },
        $set: {
          status: "failed",
          verificationResult: "valid",
          failureCode: "order_not_payable",
          gatewayTransactionId,
          gatewayValidationId,
          verifiedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    );
    return {
      outcome: "invalid",
      failureCode: "order_not_payable",
      orderId: String(attempt.orderId),
      orderPaid: false,
    };
  }

  const settledPayment = await collection().findOneAndUpdate(
    {
      _id: payment._id,
      orderId: attempt.orderId,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
      status: { $ne: "succeeded" },
    },
    {
      $set: {
        status: "succeeded",
        providerReference: attempt.tranId,
        gatewayTransactionId,
        gatewayValidationId,
        failureCode: null,
        paidAt: now,
        updatedAt: now,
      },
    },
    { returnDocument: "after" },
  );
  if (!settledPayment) {
    await ordersCollection().updateOne(
      { _id: attempt.orderId, status: "paid", paidAt: now },
      { $set: { status: "pending_payment", paidAt: null, updatedAt: new Date() } },
    );
    throw paymentStateConflict();
  }

  await attemptsCollection().updateOne(
    { _id: attempt._id },
    {
      $inc: { verificationAttempts: 1 },
      $set: {
        status: "succeeded",
        verificationResult: "valid",
        failureCode: null,
        gatewayTransactionId,
        gatewayValidationId,
        verifiedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    },
  );

  if (claimedOrder.items?.length) {
    await productsCollection().bulkWrite(
      claimedOrder.items.map((item) => ({
        updateOne: {
          filter: { _id: item.productId },
          update: { $inc: { totalSales: item.quantity }, $set: { updatedAt: now } },
        },
      })),
    );
  }

  await entitlementsService.grantEntitlementsForOrder(claimedOrder, now);

  return { outcome: "settled", orderId: String(attempt.orderId), orderPaid: true };
}

async function handleSuccessVerification(payload) {
  if (!payload.tranId || !payload.valId) {
    throw invalidCallback();
  }
  const attempt = await attemptsCollection().findOne({ tranId: payload.tranId });
  if (!attempt) {
    throw invalidCallback();
  }
  return verifyAndSettleAttempt(attempt, { valId: payload.valId });
}

async function handleTerminalGatewayCallback(payload, kind) {
  if (!payload.tranId) {
    throw invalidCallback();
  }
  const attempt = await attemptsCollection().findOne({ tranId: payload.tranId });
  if (!attempt || attempt.status === "initiating") {
    throw invalidCallback();
  }

  const [order, payment] = await Promise.all([
    ordersCollection().findOne({ _id: attempt.orderId }),
    collection().findOne({ _id: attempt.paymentId }),
  ]);
  const orderPaid = order?.status === "paid" || payment?.status === "succeeded";
  if (orderPaid || attempt.status === "succeeded" || attempt.status === "duplicate") {
    return { outcome: "duplicate", orderPaid, orderId: String(attempt.orderId) };
  }

  const now = new Date();
  const failureCode = kind === "cancelled" ? "gateway_cancelled" : "gateway_failed";
  await attemptsCollection().updateOne(
    { _id: attempt._id, status: "pending" },
    {
      $set: {
        status: kind === "cancelled" ? "cancelled" : "failed",
        verificationResult: "not_checked",
        failureCode,
        completedAt: now,
        updatedAt: now,
      },
    },
  );
  await collection().updateOne(
    { _id: attempt.paymentId, status: "processing", providerReference: attempt.tranId },
    { $set: { status: "failed", failureCode, updatedAt: now } },
  );

  return { outcome: kind, orderPaid: false, orderId: String(attempt.orderId) };
}

/** Handles SSLCommerz success callback (and IPN with val_id) using server-side validation. */
export async function processSuccessCallback(body) {
  const payload = normalizeCallbackPayload(body);
  return handleSuccessVerification(payload);
}

/** Handles SSLCommerz failure callback; never downgrades a verified paid order. */
export async function processFailCallback(body) {
  const payload = normalizeCallbackPayload(body);
  return handleTerminalGatewayCallback(payload, "failed");
}

/** Handles SSLCommerz cancellation callback; never downgrades a verified paid order. */
export async function processCancelCallback(body) {
  const payload = normalizeCallbackPayload(body);
  return handleTerminalGatewayCallback(payload, "cancelled");
}

/**
 * Handles asynchronous SSLCommerz IPN. Successful IPNs are verified through the
 * validation API exactly like browser success callbacks; failures without a
 * val_id follow the same terminal handling as fail/cancel callbacks.
 */
export async function processIpnCallback(body) {
  const payload = normalizeCallbackPayload(body);
  if (!payload.tranId) {
    throw invalidCallback();
  }
  if (payload.valId) {
    return handleSuccessVerification(payload);
  }
  const upperStatus = (payload.status ?? "").toUpperCase();
  if (upperStatus.includes("CANCEL")) {
    return handleTerminalGatewayCallback(payload, "cancelled");
  }
  if (upperStatus.includes("FAIL")) {
    return handleTerminalGatewayCallback(payload, "failed");
  }
  throw invalidCallback();
}

const PAYMENT_STATUSES = ["pending", "processing", "succeeded", "failed", "expired"];

async function summarizePayments(filter) {
  const [statusRows, providerRows] = await Promise.all([
    collection()
      .aggregate([
        { $match: filter },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            amountMinor: { $sum: "$amountMinor" },
          },
        },
      ])
      .toArray(),
    collection()
      .aggregate([
        { $match: filter },
        {
          $group: {
            _id: "$provider",
            count: { $sum: 1 },
            amountMinor: { $sum: "$amountMinor" },
            succeededCount: {
              $sum: { $cond: [{ $eq: ["$status", "succeeded"] }, 1, 0] },
            },
            succeededAmountMinor: {
              $sum: {
                $cond: [{ $eq: ["$status", "succeeded"] }, "$amountMinor", 0],
              },
            },
            pendingCount: {
              $sum: { $cond: [{ $in: ["$status", ["pending", "processing"]] }, 1, 0] },
            },
            pendingAmountMinor: {
              $sum: {
                $cond: [{ $in: ["$status", ["pending", "processing"]] }, "$amountMinor", 0],
              },
            },
            failedCount: {
              $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] },
            },
            expiredCount: {
              $sum: { $cond: [{ $eq: ["$status", "expired"] }, 1, 0] },
            },
          },
        },
      ])
      .toArray(),
  ]);

  const statusMap = new Map(
    statusRows.map((row) => [
      row._id,
      { count: Number(row.count ?? 0), amountMinor: Number(row.amountMinor ?? 0) },
    ]),
  );
  const byStatus = Object.fromEntries(
    PAYMENT_STATUSES.map((status) => [status, statusMap.get(status)?.count ?? 0]),
  );
  const byStatusAmountMinor = Object.fromEntries(
    PAYMENT_STATUSES.map((status) => [status, statusMap.get(status)?.amountMinor ?? 0]),
  );
  const total = statusRows.reduce((sum, row) => sum + Number(row.count ?? 0), 0);

  return {
    currency: env.PLATFORM_CURRENCY,
    total,
    byStatus,
    byStatusAmountMinor,
    byProvider: providerRows
      .map((row) => ({
        provider: row._id ?? "unknown",
        count: Number(row.count ?? 0),
        amountMinor: Number(row.amountMinor ?? 0),
        succeededCount: Number(row.succeededCount ?? 0),
        succeededAmountMinor: Number(row.succeededAmountMinor ?? 0),
        pendingCount: Number(row.pendingCount ?? 0),
        pendingAmountMinor: Number(row.pendingAmountMinor ?? 0),
        failedCount: Number(row.failedCount ?? 0),
        expiredCount: Number(row.expiredCount ?? 0),
      }))
      .sort(
        (left, right) => right.count - left.count || left.provider.localeCompare(right.provider),
      ),
    succeededAmountMinor: byStatusAmountMinor.succeeded ?? 0,
    pendingAmountMinor: (byStatusAmountMinor.pending ?? 0) + (byStatusAmountMinor.processing ?? 0),
    failedCount: byStatus.failed ?? 0,
    expiredCount: byStatus.expired ?? 0,
  };
}

/**
 * Read-only payment monitoring for admins. There is intentionally no endpoint
 * to set a payment status here: payments only succeed through verified
 * SSLCommerz server-side validation and settlement, never by admin fiat.
 */
export async function listAdminPayments(query) {
  const baseFilter = {};

  if (query.provider) {
    baseFilter.provider = query.provider;
  }

  if (query.q) {
    const pattern = new RegExp(escapeRegex(query.q), "i");
    const [orders, users] = await Promise.all([
      ordersCollection()
        .find({ orderNumber: pattern }, { projection: { _id: 1 } })
        .limit(200)
        .toArray(),
      usersCollection()
        .find({ $or: [{ email: pattern }, { name: pattern }] }, { projection: { _id: 1 } })
        .limit(200)
        .toArray(),
    ]);
    baseFilter.$or = [
      { orderId: { $in: orders.map((order) => order._id) } },
      { buyerUserId: { $in: users.map((user) => user._id) } },
    ];
  }

  const filter = query.status ? { ...baseFilter, status: query.status } : baseFilter;
  const fingerprint = createFingerprint({
    status: query.status ?? null,
    provider: query.provider ?? null,
    q: query.q ?? null,
  });

  const [page, summary] = await Promise.all([
    findCursorPage(collection(), {
      filter,
      sort: paymentSort,
      limit: query.limit,
      cursor: query.cursor,
      page: query.page,
      pageSize: query.pageSize,
      fingerprint,
      mapDoc: (doc) => doc,
    }),
    summarizePayments(baseFilter),
  ]);

  if (page.data.length === 0) {
    return { ...page, summary };
  }

  const orderIds = [...new Set(page.data.map((doc) => String(doc.orderId)))].map((id) =>
    toObjectId(id),
  );
  const buyerIds = [...new Set(page.data.map((doc) => String(doc.buyerUserId)))].map((id) =>
    toObjectId(id),
  );
  const [orders, buyers] = await Promise.all([
    ordersCollection()
      .find(
        { _id: { $in: orderIds } },
        {
          projection: {
            orderNumber: 1,
            status: 1,
            totalMinor: 1,
            currency: 1,
            paidAt: 1,
            createdAt: 1,
            "items.titleSnapshot": 1,
          },
        },
      )
      .toArray(),
    usersCollection()
      .find({ _id: { $in: buyerIds } }, { projection: { name: 1, email: 1 } })
      .toArray(),
  ]);

  const orderMap = new Map(orders.map((order) => [String(order._id), order]));
  const buyerMap = new Map(buyers.map((buyer) => [String(buyer._id), buyer]));

  return {
    ...page,
    data: page.data.map((doc) => {
      const order = orderMap.get(String(doc.orderId)) ?? null;
      const buyer = buyerMap.get(String(doc.buyerUserId)) ?? null;
      return {
        ...toPaymentDto(doc),
        providerReference: doc.providerReference ?? null,
        orderNumber: order?.orderNumber ?? null,
        orderStatus: order?.status ?? null,
        orderTotalMinor: order ? Number(order.totalMinor) : null,
        orderCurrency: order?.currency ?? null,
        orderPaidAt: toIso(order?.paidAt ?? null),
        orderItems: Array.isArray(order?.items)
          ? order.items.map((item) => item.titleSnapshot)
          : [],
        buyer: buyer ? { id: String(buyer._id), name: buyer.name, email: buyer.email } : null,
      };
    }),
    summary,
  };
}
