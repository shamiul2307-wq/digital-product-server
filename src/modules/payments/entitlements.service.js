import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { isDuplicateKeyError } from "../../lib/api-error.js";

const collection = () => getCollection(COLLECTIONS.entitlements);

/**
 * Grants one active entitlement per order item after a verified payment has
 * claimed the order. Upserts are idempotent, so retries or duplicate callbacks
 * can never create a second entitlement.
 */
export async function grantEntitlementsForOrder(order, grantedAt = new Date()) {
  let granted = 0;

  for (const item of order.items ?? []) {
    try {
      const result = await collection().updateOne(
        { orderId: order._id, productId: item.productId },
        {
          $setOnInsert: {
            orderId: order._id,
            buyerUserId: order.buyerUserId,
            productId: item.productId,
            sellerId: item.sellerId,
            status: "active",
            grantedAt,
            revokedAt: null,
            createdAt: grantedAt,
            updatedAt: grantedAt,
          },
        },
        { upsert: true },
      );
      if (result.upsertedCount > 0) {
        granted += 1;
      }
    } catch (error) {
      // A concurrent duplicate upsert can race on the unique order/product index.
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }
  }

  return granted;
}

/** Returns the active entitlement owned by the buyer for an order item, if any. */
export async function findActiveEntitlement({ buyerUserId, orderId, productId }) {
  return collection().findOne(
    {
      buyerUserId,
      orderId,
      productId,
      status: "active",
    },
    { projection: { _id: 1 } },
  );
}

export async function listActiveEntitlementsForBuyer(buyerUserId) {
  return collection()
    .find({ buyerUserId, status: "active" })
    .sort({ grantedAt: -1, _id: -1 })
    .toArray();
}
