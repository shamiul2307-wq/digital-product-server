import { getCollection } from "../../config/database.js";
import { env } from "../../config/env.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError } from "../../lib/api-error.js";
import { readStoredBuffer } from "../../lib/file-storage.js";
import { toObjectId } from "../../lib/mongo.js";
import { createFingerprint, createSort, findCursorPage } from "../../lib/pagination.js";
import { toIso } from "../../lib/serialize.js";
import * as entitlementsService from "../payments/entitlements.service.js";
import * as ordersService from "../orders/orders.service.js";
import * as paymentsService from "../payments/payments.service.js";
import * as usersService from "../users/users.service.js";

const usersCollection = () => getCollection(COLLECTIONS.users);
const productsCollection = () => getCollection(COLLECTIONS.products);
const filesCollection = () => getCollection(COLLECTIONS.productFiles);
const ordersCollection = () => getCollection(COLLECTIONS.orders);
const reviewsCollection = () => getCollection(COLLECTIONS.reviews);
const downloadEventsCollection = () => getCollection(COLLECTIONS.downloadEvents);
const reviewSort = createSort("newest", "createdAt", -1);

function buyerIdOf(actor) {
  return toObjectId(actor.id, "buyerUserId");
}

function downloadNotAvailable() {
  return new ApiError(
    404,
    "DOWNLOAD_NOT_AVAILABLE",
    "This download is not available for your account.",
  );
}

async function loadBuyerOrders(buyerId) {
  return ordersCollection()
    .find({ buyerUserId: buyerId })
    .sort({ createdAt: -1, _id: -1 })
    .toArray();
}

/** Paid orders ordered by settlement time (newest first), then creation time. */
function paidOrdersNewestFirst(orders) {
  return orders
    .filter((order) => order.status === "paid")
    .slice()
    .sort((a, b) => {
      const aTime = (a.paidAt ?? a.createdAt)?.getTime?.() ?? 0;
      const bTime = (b.paidAt ?? b.createdAt)?.getTime?.() ?? 0;
      if (bTime !== aTime) {
        return bTime - aTime;
      }
      return String(b._id).localeCompare(String(a._id));
    });
}

async function buildDownloads(buyerId) {
  const entitlements = await entitlementsService.listActiveEntitlementsForBuyer(buyerId);
  if (entitlements.length === 0) {
    return {
      availableFiles: 0,
      downloadedFiles: 0,
      totalDownloads: 0,
      lastDownloadedAt: null,
      items: [],
    };
  }

  const orderIds = [...new Set(entitlements.map((entry) => String(entry.orderId)))].map((id) =>
    toObjectId(id),
  );
  const productIds = [...new Set(entitlements.map((entry) => String(entry.productId)))].map((id) =>
    toObjectId(id),
  );

  const [orders, products, files, eventRows] = await Promise.all([
    ordersCollection()
      .find({ _id: { $in: orderIds }, buyerUserId: buyerId })
      .toArray(),
    productsCollection()
      .find({ _id: { $in: productIds } }, { projection: { title: 1, slug: 1 } })
      .toArray(),
    filesCollection()
      .find({ productId: { $in: productIds } })
      .sort({ createdAt: 1, _id: 1 })
      .toArray(),
    downloadEventsCollection()
      .aggregate([
        { $match: { buyerUserId: buyerId } },
        {
          $group: {
            _id: { orderId: "$orderId", productId: "$productId", fileId: "$fileId" },
            count: { $sum: 1 },
            lastDownloadedAt: { $max: "$downloadedAt" },
          },
        },
      ])
      .toArray(),
  ]);

  const paidOrderMap = new Map(
    orders.filter((order) => order.status === "paid").map((order) => [String(order._id), order]),
  );
  const usableEntitlements = entitlements.filter((entry) =>
    paidOrderMap.has(String(entry.orderId)),
  );
  const productMap = new Map(products.map((product) => [String(product._id), product]));
  const filesByProduct = new Map();
  for (const file of files) {
    const key = String(file.productId);
    const list = filesByProduct.get(key);
    if (list) {
      list.push(file);
    } else {
      filesByProduct.set(key, [file]);
    }
  }

  const eventMap = new Map(
    eventRows.map((row) => [`${row._id.orderId}:${row._id.productId}:${row._id.fileId}`, row]),
  );

  const items = [];
  let totalDownloads = 0;
  let downloadedFiles = 0;
  let lastDownloadedAt = null;

  for (const entitlement of usableEntitlements) {
    const order = paidOrderMap.get(String(entitlement.orderId));
    const productKey = String(entitlement.productId);
    const product = productMap.get(productKey) ?? null;
    const orderItem = (order.items ?? []).find((item) => String(item.productId) === productKey);
    const productFiles = filesByProduct.get(productKey) ?? [];

    for (const file of productFiles) {
      const event = eventMap.get(`${order._id}:${productKey}:${file._id}`);
      const downloadCount = event?.count ?? 0;
      const itemLastDownloadedAt = event ? toIso(event.lastDownloadedAt) : null;

      totalDownloads += downloadCount;
      if (downloadCount > 0) {
        downloadedFiles += 1;
      }
      if (itemLastDownloadedAt && (!lastDownloadedAt || itemLastDownloadedAt > lastDownloadedAt)) {
        lastDownloadedAt = itemLastDownloadedAt;
      }

      items.push({
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        productId: productKey,
        productTitle: product?.title ?? orderItem?.titleSnapshot ?? "Product",
        productSlug: product?.slug ?? null,
        fileId: String(file._id),
        name: file.originalName,
        extension: file.extension,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        downloadUrl: `/api/v1/buyer/downloads/${order._id}/${productKey}/${file._id}`,
        downloadCount,
        lastDownloadedAt: itemLastDownloadedAt,
      });
    }
  }

  return {
    availableFiles: items.length,
    downloadedFiles,
    totalDownloads,
    lastDownloadedAt,
    items,
  };
}

async function buildReviewSummary(buyerId) {
  const rows = await reviewsCollection()
    .aggregate([
      { $match: { buyerUserId: buyerId } },
      {
        $group: {
          _id: { status: "$status", rating: "$rating" },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let total = 0;
  let published = 0;
  let hidden = 0;
  let removed = 0;
  let ratingSum = 0;

  for (const row of rows) {
    const count = row.count ?? 0;
    total += count;
    ratingSum += (row._id?.rating ?? 0) * count;
    if (row._id?.rating >= 1 && row._id?.rating <= 5) {
      distribution[row._id.rating] = (distribution[row._id.rating] ?? 0) + count;
    }
    if (row._id?.status === "published") {
      published += count;
    } else if (row._id?.status === "hidden") {
      hidden += count;
    } else if (row._id?.status === "removed") {
      removed += count;
    }
  }

  return {
    total,
    published,
    hidden,
    removed,
    averageRating: total > 0 ? Math.round((ratingSum / total) * 100) / 100 : 0,
    distribution,
  };
}

async function buildPurchasedProducts(buyerId, orders) {
  const paidOrders = paidOrdersNewestFirst(orders);
  const latestByProduct = new Map();

  for (const order of paidOrders) {
    for (const item of order.items ?? []) {
      const key = String(item.productId);
      if (!latestByProduct.has(key)) {
        latestByProduct.set(key, { order, item });
      }
    }
  }

  if (latestByProduct.size === 0) {
    return [];
  }

  const productIds = [...latestByProduct.keys()].map((id) => toObjectId(id));
  const [products, reviews] = await Promise.all([
    productsCollection()
      .find(
        { _id: { $in: productIds } },
        { projection: { title: 1, slug: 1, sellerId: 1, status: 1 } },
      )
      .toArray(),
    reviewsCollection()
      .find(
        { buyerUserId: buyerId, productId: { $in: productIds } },
        { projection: { _id: 1, productId: 1 } },
      )
      .toArray(),
  ]);

  const productMap = new Map(products.map((product) => [String(product._id), product]));
  const reviewMap = new Map(
    reviews.map((review) => [String(review.productId), String(review._id)]),
  );

  return [...latestByProduct.entries()].map(([productKey, { order, item }]) => {
    const product = productMap.get(productKey) ?? null;
    const reviewId = reviewMap.get(productKey) ?? null;
    let reason = null;

    if (reviewId) {
      reason = "already_reviewed";
    } else if (product && product.sellerId.equals(buyerId)) {
      reason = "own_product";
    } else if (!product || product.status !== "approved") {
      reason = "not_approved";
    }

    return {
      productId: productKey,
      title: product?.title ?? item.titleSnapshot,
      slug: product?.slug ?? null,
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      paidAt: toIso(order.paidAt),
      purchasedAt: toIso(order.paidAt ?? order.createdAt),
      licenseType: item.licenseTypeSnapshot,
      reviewId,
      canReview: reason === null,
      reason,
    };
  });
}

function toBuyerReviewDto(doc, { product = null, orderNumber = null } = {}) {
  return {
    id: String(doc._id),
    productId: String(doc.productId),
    product: product ? { id: String(product._id), title: product.title, slug: product.slug } : null,
    orderId: String(doc.orderId),
    orderNumber,
    rating: doc.rating,
    title: doc.title ?? "",
    body: doc.body ?? "",
    status: doc.status,
    editedAt: toIso(doc.editedAt),
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

export async function getBuyerDashboard(actor) {
  const buyerId = buyerIdOf(actor);
  const buyer = await usersCollection().findOne({ _id: buyerId });
  if (!buyer) {
    throw new ApiError(404, "BUYER_NOT_FOUND", "Buyer account not found.");
  }

  const orders = await loadBuyerOrders(buyerId);

  let paidOrders = 0;
  let pendingPaymentOrders = 0;
  let cancelledOrders = 0;
  let refundedOrders = 0;
  let purchasedItems = 0;
  let totalSpentMinor = 0;
  let pendingTotalMinor = 0;
  let refundedMinor = 0;

  for (const order of orders) {
    if (order.status === "paid") {
      paidOrders += 1;
      totalSpentMinor += order.totalMinor;
      for (const item of order.items ?? []) {
        purchasedItems += item.quantity;
      }
    } else if (order.status === "pending_payment") {
      pendingPaymentOrders += 1;
      pendingTotalMinor += order.totalMinor;
    } else if (order.status === "cancelled") {
      cancelledOrders += 1;
    } else if (order.status === "refunded") {
      refundedOrders += 1;
      refundedMinor += order.totalMinor;
    }
  }

  const recentDocs = orders.slice(0, 5);
  const [downloads, reviewSummary, purchasedProducts, paymentDocs] = await Promise.all([
    buildDownloads(buyerId),
    buildReviewSummary(buyerId),
    buildPurchasedProducts(buyerId, orders),
    paymentsService.findPaymentsByOrderIds(recentDocs.map((order) => order._id)),
  ]);

  const paymentMap = new Map(paymentDocs.map((payment) => [String(payment.orderId), payment]));

  return {
    buyer: {
      id: String(buyer._id),
      name: buyer.name,
      email: buyer.email,
      memberSince: toIso(buyer.createdAt),
    },
    currency: orders[0]?.currency ?? env.PLATFORM_CURRENCY,
    totals: {
      orders: orders.length,
      paidOrders,
      pendingPaymentOrders,
      cancelledOrders,
      refundedOrders,
      purchasedItems,
      totalSpentMinor,
      pendingTotalMinor,
      refundedMinor,
    },
    downloads,
    reviews: {
      ...reviewSummary,
      reviewableProducts: purchasedProducts.filter((product) => product.canReview).length,
    },
    recentPurchases: recentDocs.map((order) =>
      ordersService.toOrderDto(order, {
        payment: paymentMap.get(String(order._id)) ?? null,
      }),
    ),
  };
}

export async function listBuyerReviews(actor, query) {
  const buyerId = buyerIdOf(actor);
  const filter = { buyerUserId: buyerId };
  if (query.status) {
    filter.status = query.status;
  }
  if (query.productId) {
    filter.productId = toObjectId(query.productId, "productId");
  }

  const fingerprint = createFingerprint({
    scope: "buyer-reviews",
    buyerUserId: String(buyerId),
    status: query.status ?? null,
    productId: query.productId ?? null,
  });

  const orders = await loadBuyerOrders(buyerId);
  const [page, summary, purchasedProducts] = await Promise.all([
    findCursorPage(reviewsCollection(), {
      filter,
      sort: reviewSort,
      limit: query.limit,
      cursor: query.cursor,
      page: query.page,
      pageSize: query.pageSize,
      fingerprint,
      mapDoc: (doc) => doc,
    }),
    buildReviewSummary(buyerId),
    buildPurchasedProducts(buyerId, orders),
  ]);

  const productIds = [...new Set(page.data.map((doc) => String(doc.productId)))].map((id) =>
    toObjectId(id),
  );
  const orderIds = [...new Set(page.data.map((doc) => String(doc.orderId)))].map((id) =>
    toObjectId(id),
  );

  const [products, orderDocs] = await Promise.all([
    productIds.length > 0
      ? productsCollection()
          .find({ _id: { $in: productIds } }, { projection: { title: 1, slug: 1 } })
          .toArray()
      : [],
    orderIds.length > 0
      ? ordersCollection()
          .find({ _id: { $in: orderIds } }, { projection: { orderNumber: 1 } })
          .toArray()
      : [],
  ]);

  const productMap = new Map(products.map((product) => [String(product._id), product]));
  const orderMap = new Map(orderDocs.map((order) => [String(order._id), order.orderNumber]));

  return {
    ...page,
    data: page.data.map((doc) =>
      toBuyerReviewDto(doc, {
        product: productMap.get(String(doc.productId)) ?? null,
        orderNumber: orderMap.get(String(doc.orderId)) ?? null,
      }),
    ),
    summary: {
      ...summary,
      reviewableProducts: purchasedProducts.filter((product) => product.canReview).length,
    },
    purchasedProducts,
  };
}

export async function getBuyerProfile(actor) {
  const buyer = await usersCollection().findOne({ _id: buyerIdOf(actor) });
  if (!buyer) {
    throw new ApiError(404, "BUYER_NOT_FOUND", "Buyer account not found.");
  }
  return usersService.toUserDto(buyer);
}

export async function updateBuyerProfile(actor, input) {
  const buyerId = buyerIdOf(actor);
  const updated = await usersCollection().findOneAndUpdate(
    { _id: buyerId, role: "buyer", status: "active" },
    { $set: { name: input.name, updatedAt: new Date() } },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(404, "BUYER_NOT_FOUND", "Buyer account not found.");
  }

  return usersService.toUserDto(updated);
}

/**
 * Resolves a private delivery file only when the active buyer owns a settled
 * (paid) order containing the product. Non-owner, unpaid, and missing targets
 * all return the same 404 to avoid leaking order or file existence.
 */
export async function prepareBuyerDownload(actor, params) {
  const buyerId = buyerIdOf(actor);
  const orderId = toObjectId(params.orderId, "orderId");
  const productId = toObjectId(params.productId, "productId");
  const fileId = toObjectId(params.fileId, "fileId");

  const [entitlement, order] = await Promise.all([
    entitlementsService.findActiveEntitlement({
      buyerUserId: buyerId,
      orderId,
      productId,
    }),
    ordersCollection().findOne(
      {
        _id: orderId,
        buyerUserId: buyerId,
        status: "paid",
        "items.productId": productId,
      },
      { projection: { _id: 1 } },
    ),
  ]);
  if (!entitlement || !order) {
    throw downloadNotAvailable();
  }

  const file = await filesCollection().findOne({ _id: fileId, productId });
  if (!file) {
    throw downloadNotAvailable();
  }

  let bytes;
  try {
    bytes = await readStoredBuffer(file.storageKey);
  } catch {
    throw downloadNotAvailable();
  }

  const now = new Date();
  await downloadEventsCollection().insertOne({
    buyerUserId: buyerId,
    orderId,
    productId,
    fileId,
    downloadedAt: now,
    createdAt: now,
  });

  return {
    bytes,
    file: {
      name: file.originalName,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    },
  };
}
