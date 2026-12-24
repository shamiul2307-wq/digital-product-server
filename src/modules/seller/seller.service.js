import { env } from "../../config/env.js";
import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError, isDuplicateKeyError } from "../../lib/api-error.js";
import {
  PLATFORM_COMMISSION_BPS,
  PLATFORM_COMMISSION_PERCENT,
  SELLER_EARNINGS_BPS,
  SELLER_EARNINGS_PERCENT,
} from "../../lib/money.js";
import { toObjectId } from "../../lib/mongo.js";
import {
  createFingerprint,
  createSort,
  emptyPageResult,
  findCursorPage,
} from "../../lib/pagination.js";
import { toIso } from "../../lib/serialize.js";
import { uniqueSlug } from "../../lib/slug.js";
import { resolveProductImageUrl } from "../../lib/storage/product-image-url.js";

const applicationsCollection = () => getCollection(COLLECTIONS.sellerApplications);
const usersCollection = () => getCollection(COLLECTIONS.users);
const productsCollection = () => getCollection(COLLECTIONS.products);
const imagesCollection = () => getCollection(COLLECTIONS.productImages);
const ordersCollection = () => getCollection(COLLECTIONS.orders);
const reviewsCollection = () => getCollection(COLLECTIONS.reviews);

const salesOrderSort = createSort("newest", "createdAt", -1);
const reviewSort = createSort("newest", "createdAt", -1);

function zeroSales() {
  return {
    grossSalesMinor: 0,
    commissionMinor: 0,
    earningsMinor: 0,
    unitsSold: 0,
    paidOrders: 0,
  };
}

/**
 * The seller identity is always the authenticated user. A seller who has not
 * been approved (or whose approval was revoked) has no access to seller data.
 */
async function requireApprovedStore(actor) {
  const userId = toObjectId(actor.id);
  const application = await applicationsCollection().findOne({
    userId,
    status: "approved",
  });

  if (!application) {
    throw new ApiError(
      403,
      "SELLER_PROFILE_REQUIRED",
      "An approved seller application is required to access seller tools.",
    );
  }

  return application;
}

async function catalogStats(sellerId) {
  const rows = await productsCollection()
    .aggregate([
      { $match: { sellerId } },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          unitsSold: { $sum: "$totalSales" },
          ratingWeighted: {
            $sum: { $multiply: ["$ratingAvg", { $ifNull: ["$ratingCount", 0] }] },
          },
          ratingCount: { $sum: { $ifNull: ["$ratingCount", 0] } },
        },
      },
    ])
    .toArray();

  const counts = {
    draft: 0,
    pendingReview: 0,
    approved: 0,
    rejected: 0,
    archived: 0,
  };
  let unitsSold = 0;
  let ratingWeighted = 0;
  let ratingCount = 0;

  for (const row of rows) {
    const key =
      row._id === "pending_review"
        ? "pendingReview"
        : row._id === "approved"
          ? "approved"
          : row._id === "draft"
            ? "draft"
            : row._id === "rejected"
              ? "rejected"
              : "archived";
    counts[key] = row.count;
    unitsSold += row.unitsSold ?? 0;
    ratingWeighted += row.ratingWeighted ?? 0;
    ratingCount += row.ratingCount ?? 0;
  }

  return {
    counts: {
      ...counts,
      total:
        counts.draft + counts.pendingReview + counts.approved + counts.rejected + counts.archived,
    },
    unitsSold,
    ratingAvg: ratingCount > 0 ? Math.round((ratingWeighted / ratingCount) * 100) / 100 : 0,
    ratingCount,
  };
}

async function salesTotals(sellerId) {
  const rows = await ordersCollection()
    .aggregate([
      { $match: { status: "paid", "items.sellerId": sellerId } },
      { $unwind: "$items" },
      { $match: { "items.sellerId": sellerId } },
      {
        $group: {
          _id: null,
          grossSalesMinor: { $sum: "$items.subtotalMinor" },
          commissionMinor: { $sum: "$items.commissionMinor" },
          earningsMinor: { $sum: "$items.sellerEarningsMinor" },
          unitsSold: { $sum: "$items.quantity" },
          orderIds: { $addToSet: "$_id" },
        },
      },
      {
        $project: {
          _id: 0,
          grossSalesMinor: 1,
          commissionMinor: 1,
          earningsMinor: 1,
          unitsSold: 1,
          paidOrders: { $size: "$orderIds" },
        },
      },
    ])
    .toArray();

  return rows[0] ?? zeroSales();
}

function toStoreProfileDto(application, user, catalog, sales) {
  return {
    id: String(application._id),
    userId: String(application.userId),
    storeName: application.storeName,
    slug: application.slug,
    description: application.description ?? "",
    status: application.status,
    ownerName: user?.name ?? null,
    email: user?.email ?? null,
    memberSince: toIso(application.reviewedAt ?? application.createdAt),
    updatedAt: toIso(application.updatedAt),
    stats: {
      totalProducts: catalog.counts.total,
      approvedProducts: catalog.counts.approved,
      pendingReview: catalog.counts.pendingReview,
      draft: catalog.counts.draft,
      rejected: catalog.counts.rejected,
      archived: catalog.counts.archived,
      unitsSold: catalog.unitsSold,
      ratingAvg: catalog.ratingAvg,
      ratingCount: catalog.ratingCount,
    },
    sales: { currency: env.PLATFORM_CURRENCY, ...sales },
  };
}

export async function getSellerProfile(actor) {
  const application = await requireApprovedStore(actor);
  const userId = toObjectId(actor.id);
  const [user, catalog, sales] = await Promise.all([
    usersCollection().findOne({ _id: userId }, { projection: { name: 1, email: 1 } }),
    catalogStats(userId),
    salesTotals(userId),
  ]);

  return toStoreProfileDto(application, user, catalog, sales);
}

export async function updateSellerProfile(actor, input) {
  const current = await requireApprovedStore(actor);
  const update = { updatedAt: new Date() };

  if (input.storeName !== undefined && input.storeName !== current.storeName) {
    update.storeName = input.storeName;
    update.slug = await uniqueSlug(applicationsCollection(), input.storeName, {
      excludeId: current._id,
    });
  }

  if (input.description !== undefined) {
    update.description = input.description;
  }

  try {
    const updated = await applicationsCollection().findOneAndUpdate(
      { _id: current._id, userId: current.userId, status: "approved" },
      { $set: update },
      { returnDocument: "after" },
    );

    if (!updated) {
      throw new ApiError(
        409,
        "SELLER_STATE_CONFLICT",
        "The seller profile changed while it was being updated.",
      );
    }

    const userId = toObjectId(actor.id);
    const [user, catalog, sales] = await Promise.all([
      usersCollection().findOne({ _id: userId }, { projection: { name: 1, email: 1 } }),
      catalogStats(userId),
      salesTotals(userId),
    ]);

    return toStoreProfileDto(updated, user, catalog, sales);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ApiError(409, "SLUG_CONFLICT", "This store slug is already taken.");
    }

    throw error;
  }
}

// ---------------------------------------------------------------------------
// Sales reporting helpers
// ---------------------------------------------------------------------------

function toSaleItem(order, item) {
  return {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    productId: String(item.productId),
    title: item.titleSnapshot,
    licenseType: item.licenseTypeSnapshot,
    priceMinor: item.priceMinor,
    quantity: item.quantity,
    subtotalMinor: item.subtotalMinor,
    commissionMinor: item.commissionMinor,
    sellerEarningsMinor: item.sellerEarningsMinor,
    currency: order.currency,
    paidAt: toIso(order.paidAt),
    createdAt: toIso(order.createdAt),
  };
}

function sellerItemsOf(order, sellerId) {
  return order.items.filter((item) => item.sellerId.equals(sellerId));
}

function rateSummary() {
  return {
    commissionRateBps: PLATFORM_COMMISSION_BPS,
    commissionRatePercent: PLATFORM_COMMISSION_PERCENT,
    sellerEarningsRateBps: SELLER_EARNINGS_BPS,
    sellerEarningsPercent: SELLER_EARNINGS_PERCENT,
  };
}

export async function listSellerSales(actor, query) {
  await requireApprovedStore(actor);
  const sellerId = toObjectId(actor.id);

  const fingerprint = createFingerprint({
    scope: "seller-sales",
    sellerId: String(sellerId),
  });

  const page = await findCursorPage(ordersCollection(), {
    filter: { status: "paid", "items.sellerId": sellerId },
    sort: salesOrderSort,
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint,
    mapDoc: (doc) => doc,
  });

  const summary = await salesTotals(sellerId);
  const data = page.data.flatMap((order) =>
    sellerItemsOf(order, sellerId).map((item) => toSaleItem(order, item)),
  );

  return {
    ...page,
    data,
    summary: { currency: env.PLATFORM_CURRENCY, ...rateSummary(), ...summary },
  };
}

export async function getSellerReports(actor) {
  await requireApprovedStore(actor);
  const sellerId = toObjectId(actor.id);

  const [summary, monthlyRows, productRows] = await Promise.all([
    salesTotals(sellerId),
    ordersCollection()
      .aggregate([
        { $match: { status: "paid", "items.sellerId": sellerId } },
        { $unwind: "$items" },
        { $match: { "items.sellerId": sellerId } },
        {
          $group: {
            _id: {
              $dateToString: {
                format: "%Y-%m",
                date: { $ifNull: ["$paidAt", "$createdAt"] },
              },
            },
            grossSalesMinor: { $sum: "$items.subtotalMinor" },
            commissionMinor: { $sum: "$items.commissionMinor" },
            earningsMinor: { $sum: "$items.sellerEarningsMinor" },
            unitsSold: { $sum: "$items.quantity" },
            orderIds: { $addToSet: "$_id" },
          },
        },
        {
          $project: {
            _id: 0,
            month: "$_id",
            grossSalesMinor: 1,
            commissionMinor: 1,
            earningsMinor: 1,
            unitsSold: 1,
            paidOrders: { $size: "$orderIds" },
          },
        },
        { $sort: { month: -1 } },
        { $limit: 24 },
      ])
      .toArray(),
    ordersCollection()
      .aggregate([
        { $match: { status: "paid", "items.sellerId": sellerId } },
        { $unwind: "$items" },
        { $match: { "items.sellerId": sellerId } },
        {
          $group: {
            _id: "$items.productId",
            title: { $last: "$items.titleSnapshot" },
            unitsSold: { $sum: "$items.quantity" },
            grossSalesMinor: { $sum: "$items.subtotalMinor" },
            commissionMinor: { $sum: "$items.commissionMinor" },
            sellerEarningsMinor: { $sum: "$items.sellerEarningsMinor" },
            orderIds: { $addToSet: "$_id" },
          },
        },
        {
          $project: {
            _id: 0,
            productId: "$_id",
            title: 1,
            unitsSold: 1,
            grossSalesMinor: 1,
            commissionMinor: 1,
            sellerEarningsMinor: 1,
            paidOrders: { $size: "$orderIds" },
          },
        },
        { $sort: { sellerEarningsMinor: -1, unitsSold: -1, title: 1 } },
        { $limit: 10 },
      ])
      .toArray(),
  ]);

  const productIds = productRows.map((row) => row.productId);
  const products =
    productIds.length > 0
      ? await productsCollection()
          .find({ _id: { $in: productIds } }, { projection: { slug: 1, status: 1 } })
          .toArray()
      : [];
  const productMap = new Map(products.map((product) => [String(product._id), product]));

  return {
    currency: env.PLATFORM_CURRENCY,
    ...rateSummary(),
    summary,
    monthly: monthlyRows,
    products: productRows.map((row) => ({
      ...row,
      productId: String(row.productId),
      slug: productMap.get(String(row.productId))?.slug ?? null,
      status: productMap.get(String(row.productId))?.status ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Reviews for the seller's catalog (read-only; moderation stays with admins)
// ---------------------------------------------------------------------------

async function reviewSummaryFor(productIds) {
  const empty = {
    ratingAvg: 0,
    ratingCount: 0,
    distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
  };

  if (productIds.length === 0) {
    return empty;
  }

  const rows = await reviewsCollection()
    .aggregate([
      { $match: { productId: { $in: productIds }, status: "published" } },
      { $group: { _id: "$rating", count: { $sum: 1 } } },
    ])
    .toArray();

  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let count = 0;
  let weighted = 0;

  for (const row of rows) {
    distribution[row._id] = row.count;
    count += row.count;
    weighted += row._id * row.count;
  }

  return {
    ratingAvg: count > 0 ? Math.round((weighted / count) * 100) / 100 : 0,
    ratingCount: count,
    distribution,
  };
}

function toSellerReviewDto(review, { product = null, authorName = null } = {}) {
  return {
    id: String(review._id),
    productId: String(review.productId),
    product: product ? { id: String(product._id), title: product.title, slug: product.slug } : null,
    rating: review.rating,
    title: review.title ?? "",
    body: review.body ?? "",
    authorName: authorName ?? "PixelMart buyer",
    status: review.status,
    createdAt: toIso(review.createdAt),
    updatedAt: toIso(review.updatedAt),
    editedAt: toIso(review.editedAt),
  };
}

async function enrichSellerReviews(docs) {
  if (docs.length === 0) {
    return [];
  }

  const productIds = [...new Set(docs.map((doc) => String(doc.productId)))].map((id) =>
    toObjectId(id),
  );
  const buyerIds = [...new Set(docs.map((doc) => String(doc.buyerUserId)))].map((id) =>
    toObjectId(id),
  );

  const [products, buyers] = await Promise.all([
    productsCollection()
      .find({ _id: { $in: productIds } }, { projection: { title: 1, slug: 1 } })
      .toArray(),
    usersCollection()
      .find({ _id: { $in: buyerIds } }, { projection: { name: 1 } })
      .toArray(),
  ]);

  const productMap = new Map(products.map((product) => [String(product._id), product]));
  const buyerMap = new Map(buyers.map((buyer) => [String(buyer._id), buyer.name]));

  return docs.map((doc) =>
    toSellerReviewDto(doc, {
      product: productMap.get(String(doc.productId)) ?? null,
      authorName: buyerMap.get(String(doc.buyerUserId)) ?? null,
    }),
  );
}

async function ownedProductIds(sellerId) {
  const products = await productsCollection()
    .find({ sellerId }, { projection: { _id: 1 } })
    .toArray();
  return products.map((product) => product._id);
}

export async function listSellerReviews(actor, query) {
  await requireApprovedStore(actor);
  const sellerId = toObjectId(actor.id);

  const allProductIds = await ownedProductIds(sellerId);
  let scopedProductIds = allProductIds;

  if (query.productId) {
    const requestedId = toObjectId(query.productId, "productId");
    const owned = allProductIds.some((id) => id.equals(requestedId));
    if (!owned) {
      throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
    }
    scopedProductIds = [requestedId];
  }

  const summary = await reviewSummaryFor(allProductIds);

  if (scopedProductIds.length === 0) {
    return { ...emptyPageResult(query), summary };
  }

  const filter = { productId: { $in: scopedProductIds } };
  if (query.status) {
    filter.status = query.status;
  }

  const fingerprint = createFingerprint({
    scope: "seller-reviews",
    sellerId: String(sellerId),
    productId: query.productId ?? null,
    status: query.status ?? null,
  });

  const page = await findCursorPage(reviewsCollection(), {
    filter,
    sort: reviewSort,
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint,
    mapDoc: (doc) => doc,
  });

  return {
    ...page,
    data: await enrichSellerReviews(page.data),
    summary,
  };
}

// ---------------------------------------------------------------------------
// Dashboard overview — all figures come from MongoDB aggregations.
// ---------------------------------------------------------------------------

function toProductSummary(doc, coverImage) {
  return {
    id: String(doc._id),
    title: doc.title,
    slug: doc.slug,
    status: doc.status,
    priceMinor: doc.priceMinor,
    currency: doc.currency,
    totalSales: doc.totalSales ?? 0,
    ratingAvg: doc.ratingAvg ?? 0,
    ratingCount: doc.ratingCount ?? 0,
    moderationReason: doc.moderationReason ?? null,
    coverImageUrl: resolveProductImageUrl(coverImage),
    updatedAt: toIso(doc.updatedAt),
  };
}

async function productSummaries(docs) {
  const coverIds = docs.map((doc) => doc.coverImageId).filter(Boolean);
  const covers =
    coverIds.length > 0
      ? await imagesCollection()
          .find({ _id: { $in: coverIds } }, { projection: { _id: 1, url: 1 } })
          .toArray()
      : [];
  const coverMap = new Map(covers.map((image) => [String(image._id), image]));
  return docs.map((doc) =>
    toProductSummary(
      doc,
      doc.coverImageId ? (coverMap.get(String(doc.coverImageId)) ?? null) : null,
    ),
  );
}

async function recentSales(sellerId, limit = 5) {
  const orders = await ordersCollection()
    .find({ status: "paid", "items.sellerId": sellerId })
    .sort({ paidAt: -1, _id: -1 })
    .limit(limit)
    .toArray();

  return orders.flatMap((order) =>
    sellerItemsOf(order, sellerId).map((item) => toSaleItem(order, item)),
  );
}

async function recentReviews(productIds, limit = 5) {
  if (productIds.length === 0) {
    return [];
  }

  const docs = await reviewsCollection()
    .find({ productId: { $in: productIds } })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .toArray();
  return enrichSellerReviews(docs);
}

export async function getSellerDashboard(actor) {
  const application = await requireApprovedStore(actor);
  const sellerId = toObjectId(actor.id);
  const productIds = await ownedProductIds(sellerId);

  const [catalog, sales, reviews, latestProducts, latestSales, latestReviews] = await Promise.all([
    catalogStats(sellerId),
    salesTotals(sellerId),
    reviewSummaryFor(productIds),
    productsCollection().find({ sellerId }).sort({ updatedAt: -1, _id: -1 }).limit(5).toArray(),
    recentSales(sellerId, 5),
    recentReviews(productIds, 5),
  ]);

  return {
    store: {
      id: String(application._id),
      storeName: application.storeName,
      slug: application.slug,
      description: application.description ?? "",
    },
    catalog: {
      ...catalog.counts,
      unitsSold: catalog.unitsSold,
      ratingAvg: catalog.ratingAvg,
      ratingCount: catalog.ratingCount,
    },
    sales: {
      currency: env.PLATFORM_CURRENCY,
      ...rateSummary(),
      ...sales,
    },
    reviews,
    recentProducts: await productSummaries(latestProducts),
    recentSales: latestSales,
    recentReviews: latestReviews,
  };
}
