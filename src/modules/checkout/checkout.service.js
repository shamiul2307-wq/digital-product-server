import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError } from "../../lib/api-error.js";
import { percentOfMinor, splitSale } from "../../lib/money.js";
import { toObjectId } from "../../lib/mongo.js";

const productsCollection = () => getCollection(COLLECTIONS.products);
const usersCollection = () => getCollection(COLLECTIONS.users);
const discountsCollection = () => getCollection(COLLECTIONS.discounts);

function discountNotApplicable() {
  return new ApiError(
    422,
    "DISCOUNT_NOT_APPLICABLE",
    "This discount code cannot be applied to this order.",
  );
}

function normalizeDiscountCode(value) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toUpperCase();
  return normalized || null;
}

function isDiscountCurrentlyUsable(discount, { subtotalMinor, currency, now }) {
  if (!discount || !discount.isActive) {
    return false;
  }
  if (discount.type !== "percent" && discount.type !== "fixed") {
    return false;
  }
  if (discount.currency !== currency) {
    return false;
  }
  if (subtotalMinor < (discount.minSubtotalMinor ?? 0)) {
    return false;
  }
  if (discount.startsAt && now < discount.startsAt) {
    return false;
  }
  if (discount.endsAt && now > discount.endsAt) {
    return false;
  }
  if (
    discount.maxRedemptions !== null &&
    discount.maxRedemptions !== undefined &&
    discount.redemptionCount >= discount.maxRedemptions
  ) {
    return false;
  }
  return true;
}

/**
 * Allocates an order-level discount across lines proportionally to gross line
 * value using largest remainders. Never reduces any line below 1 minor unit.
 */
function allocateLineDiscounts(lines, totalDiscountMinor, subtotalMinor) {
  if (totalDiscountMinor <= 0) {
    return lines.map(() => 0);
  }

  const products = lines.map((line) => totalDiscountMinor * line.grossMinor);
  const shares = products.map((value) => Math.floor(value / subtotalMinor));
  const remainders = products.map((value) => value % subtotalMinor);
  let remaining = totalDiscountMinor - shares.reduce((sum, value) => sum + value, 0);

  const caps = lines.map((line) => line.grossMinor - 1);
  const order = lines
    .map((_, index) => index)
    .sort((left, right) => remainders[right] - remainders[left] || left - right);

  for (const index of order) {
    if (remaining === 0) {
      break;
    }
    if (shares[index] < caps[index]) {
      shares[index] += 1;
      remaining -= 1;
    }
  }

  return shares;
}

/**
 * Server-authoritative cart pricing. Fetches current product prices and seller
 * availability from MongoDB, computes any discount, and snapshots all amounts
 * in integer minor units. When `claimDiscount` is true, a redemption is
 * consumed atomically and the caller must release it if order creation fails.
 */
export async function priceCart(rawItems, rawDiscountCode, { claimDiscount = false } = {}) {
  const items = rawItems.map((item) => ({
    productId: toObjectId(item.productId, "productId"),
    quantity: item.quantity ?? 1,
  }));
  const productIds = items.map((item) => item.productId);

  const products = await productsCollection()
    .find({ _id: { $in: productIds } })
    .toArray();
  const productMap = new Map(products.map((product) => [String(product._id), product]));

  const unavailable = [];
  for (const item of items) {
    const product = productMap.get(String(item.productId));
    if (!product || product.status !== "approved") {
      unavailable.push({ productId: String(item.productId), reason: "not_available" });
    }
  }
  if (unavailable.length > 0) {
    throw new ApiError(
      422,
      "PRODUCT_NOT_AVAILABLE",
      "One or more products are not available for purchase.",
      unavailable,
    );
  }

  const sellerIds = [...new Set(products.map((product) => String(product.sellerId)))].map((id) =>
    toObjectId(id),
  );
  const activeSellers = await usersCollection()
    .find({ _id: { $in: sellerIds }, role: "seller", status: "active" }, { projection: { _id: 1 } })
    .toArray();
  if (activeSellers.length !== sellerIds.length) {
    throw new ApiError(
      422,
      "SELLER_NOT_AVAILABLE",
      "A seller for one or more items is not currently available.",
    );
  }

  const currency = products[0]?.currency;
  if (products.some((product) => product.currency !== currency)) {
    throw new ApiError(
      422,
      "CURRENCY_MISMATCH",
      "All items in an order must use the same currency.",
    );
  }

  const lines = items.map((item) => {
    const product = productMap.get(String(item.productId));
    return {
      productId: product._id,
      sellerId: product.sellerId,
      titleSnapshot: product.title,
      slug: product.slug,
      priceMinor: product.priceMinor,
      quantity: item.quantity,
      grossMinor: product.priceMinor * item.quantity,
      licenseTypeSnapshot: product.licenseType,
    };
  });

  const subtotalMinor = lines.reduce((sum, line) => sum + line.grossMinor, 0);
  const now = new Date();
  const discountCode = normalizeDiscountCode(rawDiscountCode);
  let discount = null;
  let discountMinor = 0;

  if (discountCode) {
    const candidate = await discountsCollection().findOne({ code: discountCode });
    if (!isDiscountCurrentlyUsable(candidate, { subtotalMinor, currency, now })) {
      throw discountNotApplicable();
    }

    const rawDiscount =
      candidate.type === "percent"
        ? percentOfMinor(subtotalMinor, candidate.percentBps)
        : candidate.amountMinor;
    // Keep every line at >= 1 minor unit and the order total >= 1.
    const maxDiscount = Math.max(0, subtotalMinor - lines.length);
    discountMinor = Math.min(Math.max(0, rawDiscount), maxDiscount);
    discount = candidate;

    if (claimDiscount) {
      const claimed = await discountsCollection().findOneAndUpdate(
        {
          _id: candidate._id,
          isActive: true,
          $and: [
            { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
            { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
            {
              $or: [
                { maxRedemptions: null },
                { $expr: { $lt: ["$redemptionCount", "$maxRedemptions"] } },
              ],
            },
          ],
        },
        { $inc: { redemptionCount: 1 }, $set: { updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!claimed) {
        throw discountNotApplicable();
      }
      discount = claimed;
    }
  }

  const lineDiscounts = allocateLineDiscounts(lines, discountMinor, subtotalMinor);
  const finalLines = lines.map((line, index) => {
    const netMinor = line.grossMinor - lineDiscounts[index];
    const { commissionMinor, sellerEarningsMinor } = splitSale(netMinor);
    return {
      productId: line.productId,
      sellerId: line.sellerId,
      titleSnapshot: line.titleSnapshot,
      slug: line.slug,
      priceMinor: line.priceMinor,
      quantity: line.quantity,
      subtotalMinor: netMinor,
      discountMinor: lineDiscounts[index],
      licenseTypeSnapshot: line.licenseTypeSnapshot,
      commissionMinor,
      sellerEarningsMinor,
    };
  });

  return {
    lines: finalLines,
    currency,
    subtotalMinor,
    discountMinor,
    totalMinor: subtotalMinor - discountMinor,
    discountCode: discount ? discount.code : null,
    discount: discount
      ? {
          code: discount.code,
          type: discount.type,
          percentBps: discount.percentBps ?? null,
          amountMinor: discount.amountMinor ?? null,
        }
      : null,
  };
}

export function toQuoteDto(priced) {
  return {
    items: priced.lines.map((line) => ({
      productId: String(line.productId),
      sellerId: String(line.sellerId),
      title: line.titleSnapshot,
      slug: line.slug,
      priceMinor: line.priceMinor,
      quantity: line.quantity,
      subtotalMinor: line.subtotalMinor,
      discountMinor: line.discountMinor,
      licenseType: line.licenseTypeSnapshot,
    })),
    currency: priced.currency,
    subtotalMinor: priced.subtotalMinor,
    discountMinor: priced.discountMinor,
    totalMinor: priced.totalMinor,
    discountCode: priced.discountCode,
    discount: priced.discount,
  };
}

export async function quoteCheckout(actor, input) {
  if (!actor || actor.role !== "buyer") {
    throw new ApiError(403, "FORBIDDEN", "Only buyers can price a checkout.");
  }

  const priced = await priceCart(input.items, input.discountCode, { claimDiscount: false });
  return toQuoteDto(priced);
}

/** Releases a previously claimed discount redemption after a failed/cancelled order. */
export async function releaseDiscountClaim(code) {
  if (!code) {
    return;
  }
  await discountsCollection()
    .updateOne({ code, redemptionCount: { $gt: 0 } }, { $inc: { redemptionCount: -1 } })
    .catch(() => undefined);
}
