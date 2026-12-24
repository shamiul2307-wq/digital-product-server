import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError, isDuplicateKeyError } from "../../lib/api-error.js";
import { toObjectId } from "../../lib/mongo.js";
import { createFingerprint, createSort, findCursorPage } from "../../lib/pagination.js";
import { toIso } from "../../lib/serialize.js";

const collection = () => getCollection(COLLECTIONS.reviews);
const productsCollection = () => getCollection(COLLECTIONS.products);
const usersCollection = () => getCollection(COLLECTIONS.users);
const ordersCollection = () => getCollection(COLLECTIONS.orders);
const reviewSort = createSort("newest", "createdAt", -1);

export function toPublicReviewDto(doc, { authorName = null, product = null } = {}) {
  return {
    id: String(doc._id),
    productId: String(doc.productId),
    rating: doc.rating,
    title: doc.title ?? "",
    body: doc.body ?? "",
    authorName: authorName ?? "PixelMart buyer",
    product: product ? { id: String(product._id), title: product.title, slug: product.slug } : null,
    editedAt: toIso(doc.editedAt),
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

export function toManagedReviewDto(doc, { authorName = null } = {}) {
  return {
    ...toPublicReviewDto(doc, { authorName }),
    buyerUserId: String(doc.buyerUserId),
    orderId: String(doc.orderId),
    status: doc.status,
    moderationReason: doc.moderationReason ?? null,
    moderatedAt: toIso(doc.moderatedAt),
  };
}

async function lookupAuthorNames(docs) {
  const ids = [...new Set(docs.map((doc) => String(doc.buyerUserId)))].map((id) => toObjectId(id));
  if (ids.length === 0) {
    return new Map();
  }

  const users = await usersCollection()
    .find({ _id: { $in: ids } }, { projection: { name: 1 } })
    .toArray();

  return new Map(users.map((user) => [String(user._id), user.name]));
}

async function lookupProducts(docs) {
  const ids = [...new Set(docs.map((doc) => String(doc.productId)))].map((id) => toObjectId(id));
  if (ids.length === 0) {
    return new Map();
  }

  const products = await productsCollection()
    .find({ _id: { $in: ids } }, { projection: { title: 1, slug: 1 } })
    .toArray();

  return new Map(products.map((product) => [String(product._id), product]));
}

export async function recomputeProductRating(productId) {
  const stats = await collection()
    .aggregate([
      { $match: { productId, status: "published" } },
      {
        $group: {
          _id: null,
          average: { $avg: "$rating" },
          count: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const average = stats[0]?.average ?? 0;
  const count = stats[0]?.count ?? 0;

  await productsCollection().updateOne(
    { _id: productId },
    {
      $set: {
        ratingAvg: Math.round(average * 100) / 100,
        ratingCount: count,
        updatedAt: new Date(),
      },
    },
  );
}

export async function listPublishedProductReviews(slug, query) {
  const product = await productsCollection().findOne(
    { slug: slug.toLowerCase(), status: "approved" },
    { projection: { _id: 1 } },
  );

  if (!product) {
    throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
  }

  const page = await findCursorPage(collection(), {
    filter: { productId: product._id, status: "published" },
    sort: reviewSort,
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint: createFingerprint({ productId: String(product._id) }),
    mapDoc: (doc) => doc,
  });

  const authorNames = await lookupAuthorNames(page.data);
  return {
    ...page,
    data: page.data.map((doc) =>
      toPublicReviewDto(doc, { authorName: authorNames.get(String(doc.buyerUserId)) ?? null }),
    ),
  };
}

export async function listRecentPublishedReviews(query) {
  const docs = await collection()
    .find({ status: "published" })
    .sort({ createdAt: -1, _id: -1 })
    .limit(query.limit * 4)
    .toArray();

  if (docs.length === 0) {
    return [];
  }

  const [products, authorNames] = await Promise.all([
    lookupProducts(docs),
    lookupAuthorNames(docs),
  ]);
  const reviews = [];

  for (const doc of docs) {
    const product = products.get(String(doc.productId));
    if (!product) {
      continue;
    }

    const approved = await productsCollection().findOne(
      { _id: doc.productId, status: "approved" },
      { projection: { _id: 1 } },
    );
    if (!approved) {
      continue;
    }

    reviews.push(
      toPublicReviewDto(doc, {
        authorName: authorNames.get(String(doc.buyerUserId)) ?? null,
        product,
      }),
    );

    if (reviews.length === query.limit) {
      break;
    }
  }

  return reviews;
}

export async function createProductReview(actor, productId, input) {
  const product = await productsCollection().findOne({
    _id: productId,
    status: "approved",
  });
  if (!product) {
    throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
  }

  const buyerId = toObjectId(actor.id);
  const buyer = await usersCollection().findOne({ _id: buyerId });
  if (!buyer) {
    throw new ApiError(422, "BUYER_NOT_FOUND", "The authenticated buyer does not exist.");
  }

  if (buyer.status !== "active") {
    throw new ApiError(403, "ACCOUNT_SUSPENDED", "Suspended users cannot submit reviews.");
  }

  if (product.sellerId.equals(buyer._id)) {
    throw new ApiError(403, "REVIEW_NOT_ALLOWED", "You cannot review your own product.");
  }

  const paidOrder = await ordersCollection().findOne(
    {
      buyerUserId: buyer._id,
      status: "paid",
      "items.productId": product._id,
    },
    { projection: { _id: 1 }, sort: { createdAt: -1 } },
  );

  if (!paidOrder) {
    throw new ApiError(
      409,
      "REVIEW_NOT_ENTITLED",
      "A review requires a paid order containing this product.",
    );
  }

  const now = new Date();
  const doc = {
    productId: product._id,
    buyerUserId: buyer._id,
    orderId: paidOrder._id,
    rating: input.rating,
    title: input.title,
    body: input.body,
    status: "published",
    moderationReason: null,
    moderatedAt: null,
    editedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await collection().insertOne(doc);
    await recomputeProductRating(product._id);
    return toManagedReviewDto({ ...doc, _id: result.insertedId }, { authorName: buyer.name });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ApiError(
        409,
        "REVIEW_ALREADY_EXISTS",
        "This buyer has already reviewed this product.",
      );
    }

    throw error;
  }
}

export async function listReviews(query) {
  const filter = {};
  if (query.productId) {
    filter.productId = toObjectId(query.productId, "productId");
  }
  if (query.buyerUserId) {
    filter.buyerUserId = toObjectId(query.buyerUserId, "buyerUserId");
  }
  if (query.status) {
    filter.status = query.status;
  }

  const fingerprint = createFingerprint({
    productId: query.productId ?? null,
    buyerUserId: query.buyerUserId ?? null,
    status: query.status ?? null,
  });

  const page = await findCursorPage(collection(), {
    filter,
    sort: reviewSort,
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint,
    mapDoc: (doc) => doc,
  });

  const authorNames = await lookupAuthorNames(page.data);
  return {
    ...page,
    data: page.data.map((doc) =>
      toManagedReviewDto(doc, { authorName: authorNames.get(String(doc.buyerUserId)) ?? null }),
    ),
  };
}

export async function updateReview(actor, id, input) {
  const current = await collection().findOne({ _id: id });
  if (!current) {
    throw new ApiError(404, "REVIEW_NOT_FOUND", "Review not found.");
  }

  const isAdmin = actor.role === "admin";

  if (!isAdmin) {
    if (actor.role !== "buyer" || !current.buyerUserId.equals(toObjectId(actor.id))) {
      throw new ApiError(403, "FORBIDDEN", "You can only edit your own review.");
    }

    if (input.status !== undefined || input.moderationReason !== undefined) {
      throw new ApiError(403, "FORBIDDEN", "Only administrators can moderate reviews.");
    }

    const product = await productsCollection().findOne(
      { _id: current.productId },
      { projection: { sellerId: 1 } },
    );
    if (product && product.sellerId.equals(toObjectId(actor.id))) {
      throw new ApiError(403, "REVIEW_NOT_ALLOWED", "You cannot review your own product.");
    }

    if (current.status !== "published") {
      throw new ApiError(
        409,
        "REVIEW_NOT_EDITABLE",
        "Only published reviews can be edited by their author.",
      );
    }
  }

  const now = new Date();
  const update = { updatedAt: now };
  let contentChanged = false;

  for (const field of ["rating", "title", "body"]) {
    if (input[field] !== undefined) {
      update[field] = input[field];
      contentChanged = true;
    }
  }

  if (contentChanged) {
    update.editedAt = now;
  }

  if (input.status !== undefined) {
    update.status = input.status;
    update.moderatedAt = now;
    update.moderationReason = input.status === "published" ? null : input.moderationReason;
  }

  const updated = await collection().findOneAndUpdate(
    { _id: id },
    { $set: update },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(404, "REVIEW_NOT_FOUND", "Review not found.");
  }

  await recomputeProductRating(current.productId);
  const authorNames = await lookupAuthorNames([updated]);
  return toManagedReviewDto(updated, {
    authorName: authorNames.get(String(updated.buyerUserId)) ?? null,
  });
}

export async function deleteReview(actor, id) {
  const current = await collection().findOne({ _id: id });
  if (!current) {
    throw new ApiError(404, "REVIEW_NOT_FOUND", "Review not found.");
  }

  const isAdmin = actor.role === "admin";
  if (!isAdmin) {
    if (actor.role !== "buyer" || !current.buyerUserId.equals(toObjectId(actor.id))) {
      throw new ApiError(403, "FORBIDDEN", "You can only delete your own review.");
    }

    if (current.status === "removed") {
      throw new ApiError(
        409,
        "REVIEW_NOT_EDITABLE",
        "Reviews removed by moderation cannot be deleted by buyers.",
      );
    }
  }

  const deleted = await collection().findOneAndDelete({ _id: id });
  if (!deleted) {
    throw new ApiError(404, "REVIEW_NOT_FOUND", "Review not found.");
  }

  await recomputeProductRating(current.productId);
  return {
    id: String(current._id),
    productId: String(current.productId),
  };
}
