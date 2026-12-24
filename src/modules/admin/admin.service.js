import { getCollection } from "../../config/database.js";
import { env } from "../../config/env.js";
import { COLLECTIONS } from "../../db/collections.js";
import { toObjectId } from "../../lib/mongo.js";
import * as ordersService from "../orders/orders.service.js";
import * as productsService from "../products/products.service.js";
import * as reviewsService from "../reviews/reviews.service.js";
import * as sellerApplicationsService from "../seller-applications/seller-applications.service.js";

const MONTHS_IN_TREND = 12;
const RECENT_LIMIT = 5;

const usersCollection = () => getCollection(COLLECTIONS.users);
const applicationsCollection = () => getCollection(COLLECTIONS.sellerApplications);
const productsCollection = () => getCollection(COLLECTIONS.products);
const ordersCollection = () => getCollection(COLLECTIONS.orders);
const paymentsCollection = () => getCollection(COLLECTIONS.payments);
const reviewsCollection = () => getCollection(COLLECTIONS.reviews);
const categoriesCollection = () => getCollection(COLLECTIONS.categories);
const downloadEventsCollection = () => getCollection(COLLECTIONS.downloadEvents);

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round2(value) {
  return Math.round(number(value) * 100) / 100;
}

function toCountMap(rows) {
  return new Map(rows.map((row) => [row._id, number(row.count)]));
}

function shapeCounts(keys, countMap) {
  return Object.fromEntries(keys.map((key) => [key, countMap.get(key) ?? 0]));
}

function monthKey(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function buildMonthBuckets(now) {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MONTHS_IN_TREND - 1), 1),
  );
  const formatter = new Intl.DateTimeFormat("en-US", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });

  const buckets = [];
  for (let index = 0; index < MONTHS_IN_TREND; index += 1) {
    const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + index, 1));
    buckets.push({
      month: monthKey(date),
      label: formatter.format(date),
      orders: 0,
      paidOrders: 0,
      revenueMinor: 0,
      commissionMinor: 0,
      sellerEarningsMinor: 0,
      unitsSold: 0,
    });
  }

  return { start, buckets };
}

function shapeApplicationsQueue(applications, usersById) {
  return applications.map((application) => {
    const applicant = usersById.get(application.userId) ?? null;
    return {
      id: application.id,
      userId: application.userId,
      storeName: application.storeName,
      slug: application.slug,
      description: application.description,
      status: application.status,
      submittedAt: application.submittedAt,
      createdAt: application.createdAt,
      applicant: applicant
        ? {
            id: String(applicant._id),
            name: applicant.name,
            email: applicant.email,
            role: applicant.role,
            status: applicant.status,
          }
        : null,
    };
  });
}

/**
 * Real, live marketplace statistics for the admin overview. Every figure is
 * computed by MongoDB aggregation over the current collections; nothing is
 * hardcoded or derived from client-side list counts.
 */
export async function getAdminDashboard(actor) {
  const now = new Date();
  const since30Days = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const { start: trendStart, buckets } = buildMonthBuckets(now);

  const [
    userFacet,
    applicationFacet,
    productFacet,
    orderFacet,
    paymentFacet,
    reviewFacet,
    categoryFacet,
    downloadFacet,
    monthlyFacet,
    topProductRows,
    topSellerRows,
    pendingApplicationsPage,
    pendingProductsPage,
    pendingOrdersPage,
    recentReviewsPage,
  ] = await Promise.all([
    usersCollection()
      .aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            byRole: [{ $group: { _id: "$role", count: { $sum: 1 } } }],
            byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            activeAdmins: [{ $match: { role: "admin", status: "active" } }, { $count: "count" }],
            newLast30Days: [{ $match: { createdAt: { $gte: since30Days } } }, { $count: "count" }],
          },
        },
      ])
      .toArray(),
    applicationsCollection()
      .aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
          },
        },
      ])
      .toArray(),
    productsCollection()
      .aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            featured: [{ $match: { status: "approved", featured: true } }, { $count: "count" }],
            unitsSold: [{ $group: { _id: null, total: { $sum: "$totalSales" } } }],
          },
        },
      ])
      .toArray(),
    ordersCollection()
      .aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            paid: [
              { $match: { status: "paid" } },
              {
                $project: {
                  totalMinor: 1,
                  commissionMinor: { $sum: "$items.commissionMinor" },
                  sellerEarningsMinor: { $sum: "$items.sellerEarningsMinor" },
                  unitsSold: { $sum: "$items.quantity" },
                },
              },
              {
                $group: {
                  _id: null,
                  count: { $sum: 1 },
                  revenueMinor: { $sum: "$totalMinor" },
                  commissionMinor: { $sum: "$commissionMinor" },
                  sellerEarningsMinor: { $sum: "$sellerEarningsMinor" },
                  unitsSold: { $sum: "$unitsSold" },
                },
              },
            ],
            pending: [
              { $match: { status: "pending_payment" } },
              {
                $group: {
                  _id: null,
                  count: { $sum: 1 },
                  valueMinor: { $sum: "$totalMinor" },
                },
              },
            ],
          },
        },
      ])
      .toArray(),
    paymentsCollection()
      .aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            byStatus: [
              {
                $group: {
                  _id: "$status",
                  count: { $sum: 1 },
                  amountMinor: { $sum: "$amountMinor" },
                },
              },
            ],
            byProviderStatus: [
              {
                $group: {
                  _id: { provider: "$provider", status: "$status" },
                  count: { $sum: 1 },
                  amountMinor: { $sum: "$amountMinor" },
                },
              },
            ],
          },
        },
      ])
      .toArray(),
    reviewsCollection()
      .aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            byRating: [{ $group: { _id: "$rating", count: { $sum: 1 } } }],
            overall: [{ $group: { _id: null, averageRating: { $avg: "$rating" } } }],
            published: [
              { $match: { status: "published" } },
              { $group: { _id: null, averageRating: { $avg: "$rating" } } },
            ],
          },
        },
      ])
      .toArray(),
    categoriesCollection()
      .aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            active: [{ $match: { isActive: true } }, { $count: "count" }],
          },
        },
      ])
      .toArray(),
    downloadEventsCollection()
      .aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            last30Days: [{ $match: { downloadedAt: { $gte: since30Days } } }, { $count: "count" }],
            uniqueBuyers: [{ $group: { _id: "$buyerUserId" } }, { $count: "count" }],
          },
        },
      ])
      .toArray(),
    ordersCollection()
      .aggregate([
        {
          $match: {
            $or: [
              { createdAt: { $gte: trendStart } },
              { status: "paid", paidAt: { $gte: trendStart } },
            ],
          },
        },
        {
          $facet: {
            created: [
              { $match: { createdAt: { $gte: trendStart } } },
              {
                $group: {
                  _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } },
                  orders: { $sum: 1 },
                },
              },
            ],
            paid: [
              { $match: { status: "paid", paidAt: { $gte: trendStart } } },
              {
                $project: {
                  month: {
                    $dateToString: { format: "%Y-%m", date: "$paidAt", timezone: "UTC" },
                  },
                  totalMinor: 1,
                  commissionMinor: { $sum: "$items.commissionMinor" },
                  sellerEarningsMinor: { $sum: "$items.sellerEarningsMinor" },
                  unitsSold: { $sum: "$items.quantity" },
                },
              },
              {
                $group: {
                  _id: "$month",
                  paidOrders: { $sum: 1 },
                  revenueMinor: { $sum: "$totalMinor" },
                  commissionMinor: { $sum: "$commissionMinor" },
                  sellerEarningsMinor: { $sum: "$sellerEarningsMinor" },
                  unitsSold: { $sum: "$unitsSold" },
                },
              },
            ],
          },
        },
      ])
      .toArray(),
    ordersCollection()
      .aggregate([
        { $match: { status: "paid" } },
        { $unwind: "$items" },
        {
          $group: {
            _id: "$items.productId",
            unitsSold: { $sum: "$items.quantity" },
            revenueMinor: { $sum: "$items.subtotalMinor" },
            orderIds: { $addToSet: "$_id" },
          },
        },
        { $sort: { revenueMinor: -1, unitsSold: -1, _id: 1 } },
        { $limit: RECENT_LIMIT },
        {
          $lookup: {
            from: COLLECTIONS.products,
            localField: "_id",
            foreignField: "_id",
            as: "product",
            pipeline: [
              { $project: { title: 1, slug: 1, status: 1, ratingAvg: 1, ratingCount: 1 } },
            ],
          },
        },
      ])
      .toArray(),
    ordersCollection()
      .aggregate([
        { $match: { status: "paid" } },
        { $unwind: "$items" },
        {
          $group: {
            _id: "$items.sellerId",
            unitsSold: { $sum: "$items.quantity" },
            grossSalesMinor: { $sum: "$items.subtotalMinor" },
            commissionMinor: { $sum: "$items.commissionMinor" },
            sellerEarningsMinor: { $sum: "$items.sellerEarningsMinor" },
            orderIds: { $addToSet: "$_id" },
          },
        },
        { $sort: { grossSalesMinor: -1, unitsSold: -1, _id: 1 } },
        { $limit: RECENT_LIMIT },
        {
          $lookup: {
            from: COLLECTIONS.sellerApplications,
            let: { sellerId: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [{ $eq: ["$userId", "$$sellerId"] }, { $eq: ["$status", "approved"] }],
                  },
                },
              },
              { $project: { storeName: 1, slug: 1 } },
              { $limit: 1 },
            ],
            as: "store",
          },
        },
        {
          $lookup: {
            from: COLLECTIONS.users,
            localField: "_id",
            foreignField: "_id",
            as: "user",
            pipeline: [{ $project: { name: 1 } }],
          },
        },
      ])
      .toArray(),
    sellerApplicationsService.listSellerApplications({ status: "pending", limit: RECENT_LIMIT }),
    productsService.listManagedProducts(actor, { status: "pending_review", limit: RECENT_LIMIT }),
    ordersService.listOrders(actor, { status: "pending_payment", limit: RECENT_LIMIT }),
    reviewsService.listReviews({ limit: RECENT_LIMIT }),
  ]);

  const users = userFacet[0] ?? {};
  const userRoles = shapeCounts(["admin", "seller", "buyer"], toCountMap(users.byRole ?? []));
  const userStatuses = shapeCounts(["active", "suspended"], toCountMap(users.byStatus ?? []));

  const applications = applicationFacet[0] ?? {};
  const applicationStatuses = shapeCounts(
    ["pending", "approved", "rejected"],
    toCountMap(applications.byStatus ?? []),
  );

  const products = productFacet[0] ?? {};
  const productStatuses = shapeCounts(
    ["draft", "pending_review", "approved", "rejected", "archived"],
    toCountMap(products.byStatus ?? []),
  );

  const orders = orderFacet[0] ?? {};
  const orderStatuses = shapeCounts(
    ["pending_payment", "paid", "cancelled", "refunded"],
    toCountMap(orders.byStatus ?? []),
  );
  const paidOrderStats = orders.paid?.[0] ?? {};
  const pendingOrderStats = orders.pending?.[0] ?? {};
  const paidOrderCount = number(paidOrderStats.count);

  const payments = paymentFacet[0] ?? {};
  const paymentStatusRows = payments.byStatus ?? [];
  const paymentStatusCounts = shapeCounts(
    ["pending", "processing", "succeeded", "failed", "expired"],
    new Map(paymentStatusRows.map((row) => [row._id, number(row.count)])),
  );
  const paymentAmountByStatus = new Map(
    paymentStatusRows.map((row) => [row._id, number(row.amountMinor)]),
  );
  const providerMap = new Map();
  for (const row of payments.byProviderStatus ?? []) {
    const provider = row._id?.provider ?? "unknown";
    const status = row._id?.status ?? "unknown";
    const entry = providerMap.get(provider) ?? {
      provider,
      count: 0,
      amountMinor: 0,
      succeededCount: 0,
      succeededAmountMinor: 0,
      pendingCount: 0,
      pendingAmountMinor: 0,
      failedCount: 0,
      expiredCount: 0,
    };
    const count = number(row.count);
    const amountMinor = number(row.amountMinor);
    entry.count += count;
    entry.amountMinor += amountMinor;
    if (status === "succeeded") {
      entry.succeededCount += count;
      entry.succeededAmountMinor += amountMinor;
    } else if (status === "pending" || status === "processing") {
      entry.pendingCount += count;
      entry.pendingAmountMinor += amountMinor;
    } else if (status === "failed") {
      entry.failedCount += count;
    } else if (status === "expired") {
      entry.expiredCount += count;
    }
    providerMap.set(provider, entry);
  }
  const paymentsByProvider = [...providerMap.values()].sort(
    (left, right) => right.count - left.count || left.provider.localeCompare(right.provider),
  );

  const reviews = reviewFacet[0] ?? {};
  const reviewStatuses = shapeCounts(
    ["published", "hidden", "removed"],
    toCountMap(reviews.byStatus ?? []),
  );
  const ratingCounts = toCountMap(reviews.byRating ?? []);
  const ratingDistribution = [5, 4, 3, 2, 1].map((rating) => ({
    rating,
    count: ratingCounts.get(rating) ?? 0,
  }));

  const categories = categoryFacet[0] ?? {};
  const categoriesTotal = number(categories.total?.[0]?.count);
  const categoriesActive = number(categories.active?.[0]?.count);

  const downloads = downloadFacet[0] ?? {};

  const monthly = buckets;
  const monthlyByKey = new Map(monthly.map((bucket) => [bucket.month, bucket]));
  const monthlyData = monthlyFacet[0] ?? {};
  for (const row of monthlyData.created ?? []) {
    const bucket = monthlyByKey.get(row._id);
    if (bucket) {
      bucket.orders = number(row.orders);
    }
  }
  for (const row of monthlyData.paid ?? []) {
    const bucket = monthlyByKey.get(row._id);
    if (bucket) {
      bucket.paidOrders = number(row.paidOrders);
      bucket.revenueMinor = number(row.revenueMinor);
      bucket.commissionMinor = number(row.commissionMinor);
      bucket.sellerEarningsMinor = number(row.sellerEarningsMinor);
      bucket.unitsSold = number(row.unitsSold);
    }
  }

  const pendingApplicationUserIds = [
    ...new Set(pendingApplicationsPage.data.map((application) => application.userId)),
  ].map((id) => toObjectId(id));
  const applicants =
    pendingApplicationUserIds.length > 0
      ? await usersCollection()
          .find(
            { _id: { $in: pendingApplicationUserIds } },
            { projection: { name: 1, email: 1, role: 1, status: 1 } },
          )
          .toArray()
      : [];
  const applicantsById = new Map(applicants.map((user) => [String(user._id), user]));

  return {
    generatedAt: now.toISOString(),
    currency: env.PLATFORM_CURRENCY,
    users: {
      total: number(users.total?.[0]?.count),
      active: userStatuses.active,
      suspended: userStatuses.suspended,
      activeAdmins: number(users.activeAdmins?.[0]?.count),
      newLast30Days: number(users.newLast30Days?.[0]?.count),
      byRole: userRoles,
      byStatus: userStatuses,
    },
    sellerApplications: {
      total: number(applications.total?.[0]?.count),
      pending: applicationStatuses.pending,
      approved: applicationStatuses.approved,
      rejected: applicationStatuses.rejected,
      byStatus: applicationStatuses,
    },
    products: {
      total: number(products.total?.[0]?.count),
      draft: productStatuses.draft,
      pendingReview: productStatuses.pending_review,
      approved: productStatuses.approved,
      rejected: productStatuses.rejected,
      archived: productStatuses.archived,
      featured: number(products.featured?.[0]?.count),
      unitsSold: number(products.unitsSold?.[0]?.total),
      byStatus: productStatuses,
    },
    orders: {
      total: number(orders.total?.[0]?.count),
      pendingPayment: orderStatuses.pending_payment,
      paid: orderStatuses.paid,
      cancelled: orderStatuses.cancelled,
      refunded: orderStatuses.refunded,
      byStatus: orderStatuses,
      paidRevenueMinor: number(paidOrderStats.revenueMinor),
      commissionMinor: number(paidOrderStats.commissionMinor),
      sellerEarningsMinor: number(paidOrderStats.sellerEarningsMinor),
      unitsSold: number(paidOrderStats.unitsSold),
      averageOrderValueMinor:
        paidOrderCount > 0 ? Math.round(number(paidOrderStats.revenueMinor) / paidOrderCount) : 0,
      pendingValueMinor: number(pendingOrderStats.valueMinor),
    },
    payments: {
      total: number(payments.total?.[0]?.count),
      byStatus: paymentStatusCounts,
      byStatusAmountMinor: Object.fromEntries(
        Object.keys(paymentStatusCounts).map((status) => [
          status,
          paymentAmountByStatus.get(status) ?? 0,
        ]),
      ),
      byProvider: paymentsByProvider,
      succeededAmountMinor: paymentAmountByStatus.get("succeeded") ?? 0,
      pendingAmountMinor:
        (paymentAmountByStatus.get("pending") ?? 0) +
        (paymentAmountByStatus.get("processing") ?? 0),
      failedCount: paymentStatusCounts.failed,
      expiredCount: paymentStatusCounts.expired,
    },
    reviews: {
      total: number(reviews.total?.[0]?.count),
      published: reviewStatuses.published,
      hidden: reviewStatuses.hidden,
      removed: reviewStatuses.removed,
      byStatus: reviewStatuses,
      averageRating: round2(reviews.published?.[0]?.averageRating ?? 0),
      allReviewsAverageRating: round2(reviews.overall?.[0]?.averageRating ?? 0),
      ratingDistribution,
    },
    categories: {
      total: categoriesTotal,
      active: categoriesActive,
      inactive: categoriesTotal - categoriesActive,
    },
    downloads: {
      total: number(downloads.total?.[0]?.count),
      last30Days: number(downloads.last30Days?.[0]?.count),
      uniqueBuyers: number(downloads.uniqueBuyers?.[0]?.count),
    },
    monthly,
    topProducts: topProductRows.map((row) => {
      const product = row.product?.[0] ?? null;
      return {
        productId: String(row._id),
        title: product?.title ?? "Removed product",
        slug: product?.slug ?? null,
        status: product?.status ?? null,
        unitsSold: number(row.unitsSold),
        revenueMinor: number(row.revenueMinor),
        paidOrders: Array.isArray(row.orderIds) ? row.orderIds.length : 0,
        ratingAvg: number(product?.ratingAvg),
        ratingCount: number(product?.ratingCount),
      };
    }),
    topSellers: topSellerRows.map((row) => {
      const store = row.store?.[0] ?? null;
      const user = row.user?.[0] ?? null;
      return {
        sellerId: String(row._id),
        storeName: store?.storeName ?? user?.name ?? "Unknown seller",
        storeSlug: store?.slug ?? null,
        unitsSold: number(row.unitsSold),
        grossSalesMinor: number(row.grossSalesMinor),
        commissionMinor: number(row.commissionMinor),
        sellerEarningsMinor: number(row.sellerEarningsMinor),
        paidOrders: Array.isArray(row.orderIds) ? row.orderIds.length : 0,
      };
    }),
    queues: {
      pendingApplications: shapeApplicationsQueue(pendingApplicationsPage.data, applicantsById),
      pendingProducts: pendingProductsPage.data,
      pendingOrders: pendingOrdersPage.data,
      recentReviews: recentReviewsPage.data,
    },
  };
}
