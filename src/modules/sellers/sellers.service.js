import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError } from "../../lib/api-error.js";
import { toObjectId } from "../../lib/mongo.js";
import { toIso } from "../../lib/serialize.js";

const applicationsCollection = () => getCollection(COLLECTIONS.sellerApplications);
const productsCollection = () => getCollection(COLLECTIONS.products);
const usersCollection = () => getCollection(COLLECTIONS.users);

function toPublicSellerDto(application, { ownerName = null, stats = null } = {}) {
  return {
    id: String(application._id),
    storeName: application.storeName,
    slug: application.slug,
    description: application.description ?? "",
    ownerName,
    productCount: stats?.productCount ?? 0,
    totalSales: stats?.totalSales ?? 0,
    ratingAvg: Math.round((stats?.ratingAvg ?? 0) * 100) / 100,
    createdAt: toIso(application.createdAt),
  };
}

async function productStatsBySeller(sellerIds) {
  if (sellerIds.length === 0) {
    return new Map();
  }

  const rows = await productsCollection()
    .aggregate([
      { $match: { status: "approved", sellerId: { $in: sellerIds } } },
      {
        $group: {
          _id: "$sellerId",
          productCount: { $sum: 1 },
          totalSales: { $sum: "$totalSales" },
          ratingAvg: { $avg: "$ratingAvg" },
        },
      },
    ])
    .toArray();

  return new Map(rows.map((row) => [String(row._id), row]));
}

async function ownerNamesFor(applications) {
  const ids = [...new Set(applications.map((application) => String(application.userId)))].map(
    (id) => toObjectId(id),
  );
  if (ids.length === 0) {
    return new Map();
  }

  const owners = await usersCollection()
    .find({ _id: { $in: ids } }, { projection: { name: 1 } })
    .toArray();

  return new Map(owners.map((owner) => [String(owner._id), owner.name]));
}

export async function listPublicSellers(query) {
  const applications = await applicationsCollection()
    .find({ status: "approved" })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();

  if (applications.length === 0) {
    return [];
  }

  const [stats, ownerNames] = await Promise.all([
    productStatsBySeller(applications.map((application) => application.userId)),
    ownerNamesFor(applications),
  ]);

  return applications
    .map((application) =>
      toPublicSellerDto(application, {
        ownerName: ownerNames.get(String(application.userId)) ?? null,
        stats: stats.get(String(application.userId)) ?? null,
      }),
    )
    .filter((seller) => seller.productCount > 0)
    .sort(
      (left, right) =>
        right.totalSales - left.totalSales ||
        right.productCount - left.productCount ||
        right.ratingAvg - left.ratingAvg ||
        left.storeName.localeCompare(right.storeName),
    )
    .slice(0, query.limit);
}

export async function getPublicSellerBySlug(slug) {
  const application = await applicationsCollection().findOne({
    slug: slug.toLowerCase(),
    status: "approved",
  });

  if (!application) {
    throw new ApiError(404, "SELLER_NOT_FOUND", "Seller not found.");
  }

  const [stats, ownerNames] = await Promise.all([
    productStatsBySeller([application.userId]),
    ownerNamesFor([application]),
  ]);

  return toPublicSellerDto(application, {
    ownerName: ownerNames.get(String(application.userId)) ?? null,
    stats: stats.get(String(application.userId)) ?? null,
  });
}
