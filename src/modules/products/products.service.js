import { env } from "../../config/env.js";
import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError, isDuplicateKeyError } from "../../lib/api-error.js";
import {
  deleteProductImageAsset,
  deleteStoredBuffer,
  saveProductImage,
  saveStoredBuffer,
} from "../../lib/file-storage.js";
import { escapeRegex, toObjectId } from "../../lib/mongo.js";
import { ImgBbUploadError } from "../../lib/storage/imgbb-storage.js";
import { resolveProductImageUrl } from "../../lib/storage/product-image-url.js";
import {
  createFingerprint,
  createSort,
  emptyPageResult,
  findCursorPage,
} from "../../lib/pagination.js";
import { toIso } from "../../lib/serialize.js";
import { uniqueSlug } from "../../lib/slug.js";
import { validateImageUpload, validateProductFileUpload } from "../../lib/upload-validation.js";

export const MAX_PRODUCT_IMAGES = 8;
export const MAX_PRODUCT_FILES = 5;

const collection = () => getCollection(COLLECTIONS.products);
const usersCollection = () => getCollection(COLLECTIONS.users);
const categoriesCollection = () => getCollection(COLLECTIONS.categories);
const sellersCollection = () => getCollection(COLLECTIONS.sellerApplications);
const ordersCollection = () => getCollection(COLLECTIONS.orders);
const imagesCollection = () => getCollection(COLLECTIONS.productImages);
const filesCollection = () => getCollection(COLLECTIONS.productFiles);

const productSorts = {
  newest: createSort("newest", "createdAt", -1),
  oldest: createSort("oldest", "createdAt", 1),
  title_asc: createSort("title_asc", "title", 1),
  title_desc: createSort("title_desc", "title", -1),
  price_asc: createSort("price_asc", "priceMinor", 1),
  price_desc: createSort("price_desc", "priceMinor", -1),
  rating: createSort("rating", "ratingAvg", -1),
  rating_asc: createSort("rating_asc", "ratingAvg", 1),
  trending: createSort("trending", "totalSales", -1),
  sales_asc: createSort("sales_asc", "totalSales", 1),
};

const MATERIAL_FIELDS = [
  "title",
  "slug",
  "summary",
  "description",
  "tags",
  "features",
  "categoryId",
  "licenseType",
];

function sellerSummary(seller, ownerName = null) {
  if (!seller) {
    return null;
  }

  return {
    id: String(seller._id),
    storeName: seller.storeName,
    slug: seller.slug,
    description: seller.description ?? "",
    ownerName,
  };
}

/**
 * Public image representation. ImgBB-backed images expose their canonical
 * direct image URL; legacy local images use the visibility-checked media route.
 * Storage keys and physical paths never leave the server.
 */
export function toPublicImageDto(doc, coverImageId = null) {
  return {
    id: String(doc._id),
    url: resolveProductImageUrl(doc),
    alt: doc.alt ?? "",
    isCover: Boolean(coverImageId && doc._id.equals(coverImageId)),
  };
}

function toManagedImageDto(doc, coverImageId = null) {
  return {
    ...toPublicImageDto(doc, coverImageId),
    originalName: doc.originalName,
    extension: doc.extension,
    mimeType: doc.mimeType,
    sizeBytes: doc.sizeBytes,
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

/** Public file metadata only: no identifiers, no URLs, no storage keys. */
export function toPublicFileDto(doc) {
  return {
    name: doc.originalName,
    extension: doc.extension,
    mimeType: doc.mimeType,
    sizeBytes: doc.sizeBytes,
  };
}

function toManagedFileDto(doc) {
  return {
    ...toPublicFileDto(doc),
    id: String(doc._id),
    createdAt: toIso(doc.createdAt),
  };
}

export function toPublicProductDto(
  doc,
  { seller = null, category = null, ownerName = null, images = [], files = [] } = {},
) {
  return {
    id: String(doc._id),
    sellerId: String(doc.sellerId),
    categoryId: String(doc.categoryId),
    seller: sellerSummary(seller, ownerName),
    category: category
      ? { id: String(category._id), name: category.name, slug: category.slug }
      : null,
    title: doc.title,
    slug: doc.slug,
    summary: doc.summary,
    description: doc.description,
    tags: Array.isArray(doc.tags) ? [...doc.tags] : [],
    priceMinor: doc.priceMinor,
    compareAtPriceMinor: doc.compareAtPriceMinor ?? null,
    features: Array.isArray(doc.features) ? [...doc.features] : [],
    currency: doc.currency,
    licenseType: doc.licenseType,
    featured: Boolean(doc.featured),
    totalSales: doc.totalSales ?? 0,
    ratingAvg: doc.ratingAvg ?? 0,
    ratingCount: doc.ratingCount ?? 0,
    images: images.map((image) => toPublicImageDto(image, doc.coverImageId ?? null)),
    files: files.map(toPublicFileDto),
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

export function toManagedProductDto(
  doc,
  { seller = null, category = null, ownerName = null, images = [], files = [] } = {},
) {
  return {
    ...toPublicProductDto(doc, { seller, category, ownerName, images, files }),
    images: images.map((image) => toManagedImageDto(image, doc.coverImageId ?? null)),
    files: files.map(toManagedFileDto),
    status: doc.status,
    revision: doc.revision,
    coverImageId: doc.coverImageId ? String(doc.coverImageId) : null,
    moderationReason: doc.moderationReason ?? null,
    submittedAt: toIso(doc.submittedAt),
    reviewedAt: toIso(doc.reviewedAt),
    archivedAt: toIso(doc.archivedAt),
  };
}

function normalizeTags(tags) {
  return [...new Set(tags)];
}

function normalizeFeatures(features) {
  return features.map((feature) => feature.trim()).filter((feature) => feature.length > 0);
}

function assertValidCompareAtPrice(priceMinor, compareAtPriceMinor) {
  if (compareAtPriceMinor !== null && compareAtPriceMinor !== undefined) {
    if (compareAtPriceMinor <= priceMinor) {
      throw new ApiError(
        422,
        "COMPARE_AT_PRICE_INVALID",
        "Compare-at price must be higher than the sale price.",
        [{ field: "compareAtPriceMinor" }],
      );
    }
  }
}

async function loadProductExtras(docs) {
  if (docs.length === 0) {
    return new Map();
  }

  const productIds = docs.map((doc) => doc._id);
  const sellerIds = [...new Set(docs.map((doc) => String(doc.sellerId)))].map((id) =>
    toObjectId(id),
  );
  const categoryIds = [...new Set(docs.map((doc) => String(doc.categoryId)))].map((id) =>
    toObjectId(id),
  );

  const [sellers, categories, images, files] = await Promise.all([
    // product.sellerId references the seller's user id (the application's userId).
    sellersCollection()
      .find({ userId: { $in: sellerIds } })
      .toArray(),
    categoriesCollection()
      .find({ _id: { $in: categoryIds } })
      .toArray(),
    imagesCollection()
      .find({ productId: { $in: productIds } })
      .sort({ createdAt: 1, _id: 1 })
      .toArray(),
    filesCollection()
      .find({ productId: { $in: productIds } })
      .sort({ createdAt: 1, _id: 1 })
      .toArray(),
  ]);

  const ownerIds = [...new Set(sellers.map((seller) => String(seller.userId)))].map((id) =>
    toObjectId(id),
  );
  const owners =
    ownerIds.length > 0
      ? await usersCollection()
          .find({ _id: { $in: ownerIds } }, { projection: { name: 1 } })
          .toArray()
      : [];

  const ownerNames = new Map(owners.map((owner) => [String(owner._id), owner.name]));
  const sellerMap = new Map(sellers.map((seller) => [String(seller.userId), seller]));
  const categoryMap = new Map(categories.map((category) => [String(category._id), category]));
  const imagesByProduct = new Map();
  const filesByProduct = new Map();

  for (const image of images) {
    const key = String(image.productId);
    imagesByProduct.set(key, [...(imagesByProduct.get(key) ?? []), image]);
  }
  for (const file of files) {
    const key = String(file.productId);
    filesByProduct.set(key, [...(filesByProduct.get(key) ?? []), file]);
  }

  const extras = new Map();
  for (const doc of docs) {
    const key = String(doc._id);
    const seller = sellerMap.get(String(doc.sellerId)) ?? null;
    extras.set(key, {
      seller,
      category: categoryMap.get(String(doc.categoryId)) ?? null,
      ownerName: seller ? (ownerNames.get(String(seller.userId)) ?? null) : null,
      images: imagesByProduct.get(key) ?? [],
      files: filesByProduct.get(key) ?? [],
    });
  }

  return extras;
}

async function enrichProducts(docs) {
  const extras = await loadProductExtras(docs);
  return docs.map((doc) => toPublicProductDto(doc, extras.get(String(doc._id)) ?? {}));
}

async function enrichManagedProducts(docs) {
  const extras = await loadProductExtras(docs);
  return docs.map((doc) => toManagedProductDto(doc, extras.get(String(doc._id)) ?? {}));
}

async function enrichManagedProduct(doc) {
  const [dto] = await enrichManagedProducts([doc]);
  return dto;
}

async function assertSellerCanSell(sellerId) {
  const seller = await usersCollection().findOne({ _id: sellerId });

  if (!seller) {
    throw new ApiError(422, "SELLER_NOT_FOUND", "The specified seller does not exist.");
  }

  if (seller.status !== "active") {
    throw new ApiError(403, "USER_SUSPENDED", "Suspended sellers cannot manage products.");
  }

  if (seller.role !== "seller") {
    throw new ApiError(
      422,
      "SELLER_NOT_ELIGIBLE",
      "Products can only belong to approved seller accounts.",
    );
  }
}

async function assertCategorySelectable(categoryId) {
  const category = await categoriesCollection().findOne(
    { _id: categoryId, isActive: true },
    { projection: { _id: 1 } },
  );

  if (!category) {
    throw new ApiError(422, "CATEGORY_NOT_FOUND", "The selected active category does not exist.");
  }
}

function assertProductAccess(product, actor) {
  if (actor.role === "admin") {
    return;
  }

  if (actor.role !== "seller" || !product.sellerId.equals(toObjectId(actor.id))) {
    throw new ApiError(403, "FORBIDDEN", "You do not have permission to manage this product.");
  }
}

async function loadAccessibleProduct(actor, id) {
  const product = await collection().findOne({ _id: id });
  if (!product) {
    throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
  }

  assertProductAccess(product, actor);
  return product;
}

async function loadEditableProduct(actor, id) {
  const product = await loadAccessibleProduct(actor, id);
  if (product.status === "archived") {
    throw new ApiError(409, "PRODUCT_ARCHIVED", "Archived products cannot be edited.");
  }

  return product;
}

/**
 * Material changes to an approved listing (copy, category, license, media or
 * files) require a fresh admin review. The seller is never able to self-approve.
 */
async function bumpProductRevision(productId, now = new Date()) {
  const current = await collection().findOne({ _id: productId });
  if (!current) {
    throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
  }

  if (current.status === "archived") {
    throw new ApiError(409, "PRODUCT_ARCHIVED", "Archived products cannot be edited.");
  }

  const update = { updatedAt: now };
  if (current.status === "approved") {
    // Edited while live: take it off the marketplace until an admin re-approves.
    update.revision = current.revision + 1;
    update.status = "pending_review";
    update.featured = false;
    update.moderationReason = null;
  } else if (current.status === "pending_review") {
    // Keep the admin's in-flight moderation decision tied to the exact revision.
    update.revision = current.revision + 1;
  }

  const updated = await collection().findOneAndUpdate(
    { _id: productId, status: { $ne: "archived" } },
    { $set: update },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(409, "PRODUCT_ARCHIVED", "Archived products cannot be edited.");
  }

  return updated;
}

export async function listPublicProducts(query) {
  const filter = { status: "approved" };
  const fingerprintValues = {
    q: query.q ?? null,
    name: query.name ?? null,
    description: query.description ?? null,
    tag: query.tag ?? null,
    category: query.category ?? null,
    seller: query.seller ?? null,
    featured: query.featured ?? null,
    minRating: query.minRating ?? null,
    maxRating: query.maxRating ?? null,
    minPriceMinor: query.minPriceMinor ?? null,
    maxPriceMinor: query.maxPriceMinor ?? null,
    fileType: query.fileType ?? null,
    createdFrom: query.createdFrom ? query.createdFrom.toISOString() : null,
    createdTo: query.createdTo ? query.createdTo.toISOString() : null,
    minSales: query.minSales ?? null,
    maxSales: query.maxSales ?? null,
    sort: query.sort,
  };
  const and = [];

  // Keyword search covers name, summary, description, and tags.
  if (query.q) {
    const pattern = new RegExp(escapeRegex(query.q), "i");
    and.push({
      $or: [{ title: pattern }, { summary: pattern }, { description: pattern }, { tags: pattern }],
    });
  }
  if (query.name) {
    and.push({ title: new RegExp(escapeRegex(query.name), "i") });
  }
  if (query.description) {
    const pattern = new RegExp(escapeRegex(query.description), "i");
    and.push({ $or: [{ description: pattern }, { summary: pattern }] });
  }
  if (query.tag) {
    and.push({ tags: query.tag });
  }

  if (query.category) {
    const category = await categoriesCollection().findOne(
      { slug: query.category, isActive: true },
      { projection: { _id: 1 } },
    );

    if (!category) {
      return emptyPageResult(query);
    }

    filter.categoryId = category._id;
  }

  if (query.seller) {
    const seller = await sellersCollection().findOne(
      { slug: query.seller, status: "approved" },
      { projection: { _id: 1, userId: 1 } },
    );

    if (!seller) {
      return emptyPageResult(query);
    }

    filter.sellerId = seller.userId;
  }

  if (query.fileType) {
    // Uses the productFiles { extension, productId } index instead of scanning files per product.
    const productIds = await filesCollection().distinct("productId", {
      extension: query.fileType,
    });
    if (productIds.length === 0) {
      return emptyPageResult(query);
    }
    filter._id = { $in: productIds };
  }

  if (query.featured !== undefined) {
    filter.featured = query.featured;
  }

  if (query.minRating !== undefined || query.maxRating !== undefined) {
    filter.ratingAvg = {};
    if (query.minRating !== undefined) {
      filter.ratingAvg.$gte = query.minRating;
    }
    if (query.maxRating !== undefined) {
      filter.ratingAvg.$lte = query.maxRating;
    }
  }

  if (query.minPriceMinor !== undefined || query.maxPriceMinor !== undefined) {
    filter.priceMinor = {};
    if (query.minPriceMinor !== undefined) {
      filter.priceMinor.$gte = query.minPriceMinor;
    }
    if (query.maxPriceMinor !== undefined) {
      filter.priceMinor.$lte = query.maxPriceMinor;
    }
  }

  if (query.createdFrom !== undefined || query.createdTo !== undefined) {
    filter.createdAt = {};
    if (query.createdFrom !== undefined) {
      filter.createdAt.$gte = query.createdFrom;
    }
    if (query.createdTo !== undefined) {
      filter.createdAt.$lte = query.createdTo;
    }
  }

  if (query.minSales !== undefined || query.maxSales !== undefined) {
    filter.totalSales = {};
    if (query.minSales !== undefined) {
      filter.totalSales.$gte = query.minSales;
    }
    if (query.maxSales !== undefined) {
      filter.totalSales.$lte = query.maxSales;
    }
  }

  if (and.length > 0) {
    filter.$and = and;
  }

  const page = await findCursorPage(collection(), {
    filter,
    sort: productSorts[query.sort],
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint: createFingerprint(fingerprintValues),
    mapDoc: (doc) => doc,
  });

  return { ...page, data: await enrichProducts(page.data) };
}

export async function getPublicProductBySlug(slug) {
  const doc = await collection().findOne({ slug: slug.toLowerCase(), status: "approved" });

  if (!doc) {
    throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
  }

  const [product] = await enrichProducts([doc]);
  return product;
}

export async function getPublicProductById(productId) {
  const doc = await collection().findOne({ _id: productId, status: "approved" });

  if (!doc) {
    throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
  }

  const [product] = await enrichProducts([doc]);
  return product;
}

export async function listManagedProducts(actor, query) {
  const filter = {};

  if (query.status) {
    filter.status = query.status;
  }

  const sellerId = actor.role === "seller" ? toObjectId(actor.id) : query.sellerId;
  if (sellerId) {
    filter.sellerId = toObjectId(sellerId, "sellerId");
  }
  if (query.categoryId) {
    filter.categoryId = toObjectId(query.categoryId, "categoryId");
  }
  if (query.q) {
    const pattern = new RegExp(escapeRegex(query.q), "i");
    filter.$or = [{ title: pattern }, { slug: pattern }, { summary: pattern }];
  }

  const fingerprint = createFingerprint({
    status: query.status ?? null,
    sellerId: sellerId ? String(sellerId) : null,
    categoryId: query.categoryId ?? null,
    q: query.q ?? null,
  });

  const page = await findCursorPage(collection(), {
    filter,
    sort: productSorts.newest,
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint,
    mapDoc: (doc) => doc,
  });

  return { ...page, data: await enrichManagedProducts(page.data) };
}

export async function getManagedProduct(actor, id) {
  const product = await loadAccessibleProduct(actor, id);
  return enrichManagedProduct(product);
}

export async function createProduct(actor, input) {
  const sellerId = toObjectId(actor.id);
  await assertSellerCanSell(sellerId);

  const categoryId = toObjectId(input.categoryId, "categoryId");
  await assertCategorySelectable(categoryId);

  const currency = input.currency ?? env.PLATFORM_CURRENCY;
  if (currency !== env.PLATFORM_CURRENCY) {
    throw new ApiError(
      422,
      "CURRENCY_NOT_SUPPORTED",
      `Only ${env.PLATFORM_CURRENCY} is supported for products.`,
    );
  }

  const compareAtPriceMinor = input.compareAtPriceMinor ?? null;
  assertValidCompareAtPrice(input.priceMinor, compareAtPriceMinor);

  const now = new Date();
  const doc = {
    sellerId,
    categoryId,
    title: input.title,
    slug: input.slug ?? (await uniqueSlug(collection(), input.title)),
    summary: input.summary,
    description: input.description,
    tags: normalizeTags(input.tags),
    priceMinor: input.priceMinor,
    compareAtPriceMinor,
    features: normalizeFeatures(input.features ?? []),
    currency,
    licenseType: input.licenseType,
    status: "draft",
    revision: 1,
    featured: false,
    ratingAvg: 0,
    ratingCount: 0,
    totalSales: 0,
    fileIds: [],
    imageIds: [],
    coverImageId: null,
    moderationReason: null,
    submittedAt: null,
    reviewedAt: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await collection().insertOne(doc);
    return enrichManagedProduct({ ...doc, _id: result.insertedId });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ApiError(409, "SLUG_CONFLICT", "A product with this slug already exists.");
    }

    throw error;
  }
}

export async function updateProduct(actor, id, input) {
  const current = await loadEditableProduct(actor, id);

  const update = { updatedAt: new Date() };
  if (input.categoryId !== undefined) {
    const categoryId = toObjectId(input.categoryId, "categoryId");
    await assertCategorySelectable(categoryId);
    update.categoryId = categoryId;
  }

  for (const field of ["title", "slug", "summary", "description", "licenseType"]) {
    if (input[field] !== undefined) {
      update[field] = input[field];
    }
  }
  if (input.tags !== undefined) {
    update.tags = normalizeTags(input.tags);
  }
  if (input.features !== undefined) {
    update.features = normalizeFeatures(input.features);
  }
  if (input.priceMinor !== undefined) {
    update.priceMinor = input.priceMinor;
  }
  if (input.compareAtPriceMinor !== undefined || input.priceMinor !== undefined) {
    const nextPrice = input.priceMinor ?? current.priceMinor;
    const nextCompareAt =
      input.compareAtPriceMinor !== undefined
        ? input.compareAtPriceMinor
        : (current.compareAtPriceMinor ?? null);
    assertValidCompareAtPrice(nextPrice, nextCompareAt);
    if (input.compareAtPriceMinor !== undefined) {
      update.compareAtPriceMinor = input.compareAtPriceMinor;
    }
  }

  const materialChanged = MATERIAL_FIELDS.some((field) => input[field] !== undefined);
  if (materialChanged && (current.status === "approved" || current.status === "pending_review")) {
    update.revision = current.revision + 1;
    if (current.status === "approved") {
      update.status = "pending_review";
      update.featured = false;
      update.moderationReason = null;
    }
  }

  try {
    const updated = await collection().findOneAndUpdate(
      { _id: id, status: { $ne: "archived" } },
      { $set: update },
      { returnDocument: "after" },
    );

    if (!updated) {
      throw new ApiError(409, "PRODUCT_ARCHIVED", "Archived products cannot be edited.");
    }

    return await enrichManagedProduct(updated);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ApiError(409, "SLUG_CONFLICT", "A product with this slug already exists.");
    }

    throw error;
  }
}

export async function submitProduct(actor, id) {
  const current = await loadAccessibleProduct(actor, id);

  if (current.status !== "draft" && current.status !== "rejected") {
    throw new ApiError(
      409,
      "PRODUCT_STATE_CONFLICT",
      "Only draft or rejected products can be submitted for review.",
    );
  }

  await assertSellerCanSell(current.sellerId);
  await assertCategorySelectable(current.categoryId);

  const [fileCount, imageCount] = await Promise.all([
    filesCollection().countDocuments({ productId: current._id }),
    imagesCollection().countDocuments({ productId: current._id }),
  ]);
  const missing = [];
  if (imageCount === 0) {
    missing.push("images");
  }
  if (fileCount === 0) {
    missing.push("files");
  }

  if (missing.length > 0) {
    throw new ApiError(
      409,
      "PRODUCT_INCOMPLETE",
      "Add at least one preview image and one private digital file before submitting for review.",
      [{ missing }],
    );
  }

  const now = new Date();
  const updated = await collection().findOneAndUpdate(
    { _id: id, status: { $in: ["draft", "rejected"] } },
    {
      $set: {
        status: "pending_review",
        moderationReason: null,
        submittedAt: now,
        updatedAt: now,
      },
    },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(
      409,
      "PRODUCT_STATE_CONFLICT",
      "Only draft or rejected products can be submitted for review.",
    );
  }

  return enrichManagedProduct(updated);
}

export async function reviewProduct(id, input) {
  const current = await collection().findOne({ _id: id });
  if (!current) {
    throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
  }

  if (current.status !== "pending_review") {
    throw new ApiError(
      409,
      "PRODUCT_STATE_CONFLICT",
      "Only products pending review can receive a moderation decision.",
    );
  }

  if (current.revision !== input.revision) {
    throw new ApiError(
      409,
      "PRODUCT_REVISION_CONFLICT",
      `Product changed since it was reviewed (current revision ${current.revision}).`,
      [{ currentRevision: current.revision }],
    );
  }

  const now = new Date();
  const update =
    input.decision === "approve"
      ? {
          status: "approved",
          featured: input.featured ?? false,
          moderationReason: null,
          reviewedAt: now,
          updatedAt: now,
        }
      : {
          status: "rejected",
          featured: false,
          moderationReason: input.reason,
          reviewedAt: now,
          updatedAt: now,
        };

  const updated = await collection().findOneAndUpdate(
    { _id: id, status: "pending_review", revision: input.revision },
    { $set: update },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(
      409,
      "PRODUCT_REVISION_CONFLICT",
      "Product changed while the moderation decision was being applied.",
    );
  }

  return enrichManagedProduct(updated);
}

export async function setProductFeatured(id, featured) {
  const current = await collection().findOne({ _id: id });
  if (!current) {
    throw new ApiError(404, "PRODUCT_NOT_FOUND", "Product not found.");
  }

  if (current.status !== "approved") {
    throw new ApiError(
      409,
      "PRODUCT_STATE_CONFLICT",
      "Only approved products can be featured in the marketplace.",
    );
  }

  const updated = await collection().findOneAndUpdate(
    { _id: id, status: "approved" },
    { $set: { featured, updatedAt: new Date() } },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(409, "PRODUCT_STATE_CONFLICT", "Product is no longer approved.");
  }

  return enrichManagedProduct(updated);
}

export async function archiveProduct(actor, id) {
  const current = await loadAccessibleProduct(actor, id);

  if (current.status !== "approved" && current.status !== "pending_review") {
    throw new ApiError(
      409,
      "PRODUCT_STATE_CONFLICT",
      "Only approved or in-review products can be archived.",
    );
  }

  const now = new Date();
  const updated = await collection().findOneAndUpdate(
    { _id: id, status: { $in: ["approved", "pending_review"] } },
    { $set: { status: "archived", featured: false, archivedAt: now, updatedAt: now } },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(
      409,
      "PRODUCT_STATE_CONFLICT",
      "Only approved or in-review products can be archived.",
    );
  }

  return enrichManagedProduct(updated);
}

export async function deleteProduct(actor, id) {
  const current = await loadAccessibleProduct(actor, id);

  if (current.status !== "draft" && current.status !== "rejected") {
    throw new ApiError(
      409,
      "PRODUCT_NOT_DELETABLE",
      "Only draft or rejected products without orders can be deleted.",
    );
  }

  const referencedByOrders = await ordersCollection().countDocuments({
    "items.productId": current._id,
  });
  if (referencedByOrders > 0) {
    throw new ApiError(
      409,
      "PRODUCT_HAS_ORDERS",
      "Products referenced by orders cannot be deleted.",
    );
  }

  const [images, files] = await Promise.all([
    imagesCollection().find({ productId: current._id }).toArray(),
    filesCollection().find({ productId: current._id }).toArray(),
  ]);

  const deletion = await collection().deleteOne({
    _id: current._id,
    status: { $in: ["draft", "rejected"] },
  });

  if (deletion.deletedCount !== 1) {
    throw new ApiError(
      409,
      "PRODUCT_STATE_CONFLICT",
      "The product could not be deleted in its current state.",
    );
  }

  await Promise.all([
    imagesCollection().deleteMany({ productId: current._id }),
    filesCollection().deleteMany({ productId: current._id }),
  ]);
  await Promise.allSettled([
    ...images.map((doc) => deleteProductImageAsset(doc)),
    ...files.map((doc) => deleteStoredBuffer(doc.storageKey)),
  ]);

  return { id: String(current._id), deleted: true };
}

// ---------------------------------------------------------------------------
// Product images (previews). Image bytes live outside the public web root and
// are served by /api/v1/media/images/:id with visibility checks.
// ---------------------------------------------------------------------------

function mapImageStorageError(error) {
  if (!(error instanceof ImgBbUploadError)) {
    return error;
  }

  if (error.code === "IMGBB_TIMEOUT") {
    return new ApiError(
      504,
      "IMAGE_UPLOAD_TIMEOUT",
      "Image hosting timed out. Please try again.",
    );
  }

  if (error.code === "IMGBB_INVALID_IMAGE") {
    return new ApiError(
      422,
      "IMAGE_UPLOAD_REJECTED",
      "The image could not be validated for upload.",
    );
  }

  if (error.code === "IMGBB_NETWORK_ERROR") {
    return new ApiError(
      502,
      "IMAGE_UPLOAD_FAILED",
      "Image hosting is currently unreachable. Please try again.",
    );
  }

  return new ApiError(502, "IMAGE_UPLOAD_FAILED", "Image upload failed. Please try again.");
}

export async function uploadProductImage(actor, productId, buffer, fileHeader) {
  const product = await loadEditableProduct(actor, productId);
  const meta = validateImageUpload(buffer, fileHeader);

  const existingCount = await imagesCollection().countDocuments({ productId: product._id });
  if (existingCount >= MAX_PRODUCT_IMAGES) {
    throw new ApiError(
      409,
      "IMAGE_LIMIT_REACHED",
      `A product can have at most ${MAX_PRODUCT_IMAGES} images.`,
    );
  }

  let saved;
  try {
    saved = await saveProductImage({
      extension: meta.extension,
      buffer,
      mimeType: meta.mimeType,
      originalName: meta.originalName,
    });
  } catch (error) {
    throw mapImageStorageError(error);
  }

  const now = new Date();
  const doc = {
    productId: product._id,
    sellerId: product.sellerId,
    ...(saved.storageKey ? { storageKey: saved.storageKey } : {}),
    ...(saved.provider === "imgbb"
      ? {
          provider: "imgbb",
          url: saved.url,
          providerId: saved.providerId,
          width: saved.width,
          height: saved.height,
        }
      : {}),
    originalName: meta.originalName,
    extension: meta.extension,
    mimeType: saved.mimeType ?? meta.mimeType,
    sizeBytes: meta.sizeBytes,
    alt: "",
    createdAt: now,
    updatedAt: now,
  };

  let imageId;
  try {
    const result = await imagesCollection().insertOne(doc);
    imageId = result.insertedId;
  } catch (error) {
    await deleteProductImageAsset(doc).catch(() => undefined);
    throw error;
  }

  await collection().updateOne(
    { _id: product._id, status: { $ne: "archived" } },
    { $addToSet: { imageIds: imageId } },
  );

  if (!product.coverImageId) {
    await collection().updateOne(
      { _id: product._id, coverImageId: null },
      { $set: { coverImageId: imageId } },
    );
  }

  const updated = await bumpProductRevision(product._id, now);
  return enrichManagedProduct(updated);
}

export async function updateProductImage(actor, productId, imageId, input) {
  const product = await loadEditableProduct(actor, productId);
  const image = await imagesCollection().findOne({ _id: imageId, productId: product._id });
  if (!image) {
    throw new ApiError(404, "IMAGE_NOT_FOUND", "Product image not found.");
  }

  const now = new Date();
  if (input.alt !== undefined) {
    await imagesCollection().updateOne(
      { _id: image._id },
      { $set: { alt: input.alt, updatedAt: now } },
    );
  }

  let updated = await collection().findOne({ _id: product._id });
  if (input.cover !== undefined) {
    const coverImageId = input.cover
      ? image._id
      : product.coverImageId && product.coverImageId.equals(image._id)
        ? null
        : product.coverImageId;
    const bump = await collection().findOneAndUpdate(
      { _id: product._id, status: { $ne: "archived" } },
      { $set: { coverImageId: coverImageId ?? null, updatedAt: now } },
      { returnDocument: "after" },
    );
    if (!bump) {
      throw new ApiError(409, "PRODUCT_ARCHIVED", "Archived products cannot be edited.");
    }
    updated = await bumpProductRevision(product._id, now);
  }

  return enrichManagedProduct(updated);
}

export async function deleteProductImage(actor, productId, imageId) {
  const product = await loadEditableProduct(actor, productId);
  const image = await imagesCollection().findOne({ _id: imageId, productId: product._id });
  if (!image) {
    throw new ApiError(404, "IMAGE_NOT_FOUND", "Product image not found.");
  }

  await imagesCollection().deleteOne({ _id: image._id, productId: product._id });
  const removal = await collection().findOneAndUpdate(
    { _id: product._id, status: { $ne: "archived" } },
    { $pull: { imageIds: image._id } },
    { returnDocument: "after" },
  );
  if (!removal) {
    throw new ApiError(409, "PRODUCT_ARCHIVED", "Archived products cannot be edited.");
  }

  if (product.coverImageId && product.coverImageId.equals(image._id)) {
    const nextCover = await imagesCollection()
      .find({ productId: product._id })
      .sort({ createdAt: 1, _id: 1 })
      .limit(1)
      .next();
    await collection().updateOne(
      { _id: product._id },
      { $set: { coverImageId: nextCover ? nextCover._id : null } },
    );
  }

  await deleteProductImageAsset(image);
  const updated = await bumpProductRevision(product._id);
  return enrichManagedProduct(updated);
}

// ---------------------------------------------------------------------------
// Private digital files. Only metadata is ever returned; there is no public or
// unauthenticated download URL for these objects.
// ---------------------------------------------------------------------------

export async function uploadProductFile(actor, productId, buffer, fileHeader) {
  const product = await loadEditableProduct(actor, productId);
  const meta = validateProductFileUpload(buffer, fileHeader);

  const existingCount = await filesCollection().countDocuments({ productId: product._id });
  if (existingCount >= MAX_PRODUCT_FILES) {
    throw new ApiError(
      409,
      "FILE_LIMIT_REACHED",
      `A product can have at most ${MAX_PRODUCT_FILES} files.`,
    );
  }

  const storageKey = await saveStoredBuffer("files", meta.extension, buffer, {
    contentType: meta.mimeType,
  });
  const now = new Date();
  const doc = {
    productId: product._id,
    sellerId: product.sellerId,
    storageKey,
    originalName: meta.originalName,
    extension: meta.extension,
    mimeType: meta.mimeType,
    sizeBytes: meta.sizeBytes,
    createdAt: now,
    updatedAt: now,
  };

  let fileId;
  try {
    const result = await filesCollection().insertOne(doc);
    fileId = result.insertedId;
  } catch (error) {
    await deleteStoredBuffer(storageKey);
    throw error;
  }

  await collection().updateOne(
    { _id: product._id, status: { $ne: "archived" } },
    { $addToSet: { fileIds: fileId } },
  );

  const updated = await bumpProductRevision(product._id, now);
  return enrichManagedProduct(updated);
}

export async function deleteProductFile(actor, productId, fileId) {
  const product = await loadEditableProduct(actor, productId);
  const file = await filesCollection().findOne({ _id: fileId, productId: product._id });
  if (!file) {
    throw new ApiError(404, "FILE_NOT_FOUND", "Product file not found.");
  }

  await filesCollection().deleteOne({ _id: file._id, productId: product._id });
  await collection().updateOne({ _id: product._id }, { $pull: { fileIds: file._id } });
  await deleteStoredBuffer(file.storageKey);
  const updated = await bumpProductRevision(product._id);
  return enrichManagedProduct(updated);
}

export async function findImageWithProduct(imageId) {
  const image = await imagesCollection().findOne({ _id: imageId });
  if (!image) {
    return null;
  }

  const product = await collection().findOne({ _id: image.productId });
  if (!product) {
    return null;
  }

  return { image, product };
}
