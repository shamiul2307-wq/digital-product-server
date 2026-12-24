import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError, isDuplicateKeyError } from "../../lib/api-error.js";
import { toObjectId } from "../../lib/mongo.js";
import { toIso } from "../../lib/serialize.js";
import { uniqueSlug } from "../../lib/slug.js";

const collection = () => getCollection(COLLECTIONS.categories);
const productsCollection = () => getCollection(COLLECTIONS.products);

export function toCategoryDto(doc, productCount = 0) {
  return {
    id: String(doc._id),
    name: doc.name,
    slug: doc.slug,
    description: doc.description ?? "",
    parentId: doc.parentId ? String(doc.parentId) : null,
    isActive: doc.isActive,
    sortOrder: doc.sortOrder,
    productCount,
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

async function assertParentIsValid(parentId, selfId = null) {
  if (parentId === null) {
    return;
  }

  if (selfId && parentId.equals(selfId)) {
    throw new ApiError(422, "CATEGORY_CYCLE", "A category cannot be its own parent.");
  }

  const parent = await collection().findOne({ _id: parentId }, { projection: { _id: 1 } });
  if (!parent) {
    throw new ApiError(422, "PARENT_CATEGORY_NOT_FOUND", "The parent category does not exist.");
  }

  if (!selfId) {
    return;
  }

  let ancestorId = parent._id;
  for (let depth = 0; depth < 100 && ancestorId; depth += 1) {
    if (ancestorId.equals(selfId)) {
      throw new ApiError(
        422,
        "CATEGORY_CYCLE",
        "A category cannot be moved under one of its descendants.",
      );
    }

    const ancestor = await collection().findOne(
      { _id: ancestorId },
      { projection: { parentId: 1 } },
    );
    ancestorId = ancestor?.parentId ?? null;
  }
}

async function approvedProductCounts() {
  const rows = await productsCollection()
    .aggregate([
      { $match: { status: "approved" } },
      { $group: { _id: "$categoryId", count: { $sum: 1 } } },
    ])
    .toArray();

  return new Map(rows.map((row) => [String(row._id), row.count]));
}

export async function listActiveCategories() {
  const [docs, counts] = await Promise.all([
    collection().find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).toArray(),
    approvedProductCounts(),
  ]);

  return docs.map((doc) => toCategoryDto(doc, counts.get(String(doc._id)) ?? 0));
}

export async function getActiveCategoryById(id) {
  const doc = await collection().findOne({ _id: id, isActive: true });

  if (!doc) {
    throw new ApiError(404, "CATEGORY_NOT_FOUND", "Category not found.");
  }

  const count = await productsCollection().countDocuments({
    categoryId: doc._id,
    status: "approved",
  });

  return toCategoryDto(doc, count);
}

export async function createCategory(input) {
  const parentId = input.parentId === null ? null : toObjectId(input.parentId, "parentId");
  await assertParentIsValid(parentId);

  const now = new Date();
  const slug = input.slug ?? (await uniqueSlug(collection(), input.name));
  const doc = {
    name: input.name,
    slug,
    description: input.description,
    parentId,
    isActive: input.isActive,
    sortOrder: input.sortOrder,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await collection().insertOne(doc);
    return toCategoryDto({ ...doc, _id: result.insertedId }, 0);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ApiError(409, "SLUG_CONFLICT", "A category with this slug already exists.");
    }

    throw error;
  }
}

export async function updateCategory(id, input) {
  const current = await collection().findOne({ _id: id });
  if (!current) {
    throw new ApiError(404, "CATEGORY_NOT_FOUND", "Category not found.");
  }

  const update = { updatedAt: new Date() };

  if (input.parentId !== undefined) {
    const parentId = input.parentId === null ? null : toObjectId(input.parentId, "parentId");
    await assertParentIsValid(parentId, id);
    update.parentId = parentId;
  }

  for (const field of ["name", "slug", "description", "isActive", "sortOrder"]) {
    if (input[field] !== undefined) {
      update[field] = input[field];
    }
  }

  try {
    const updated = await collection().findOneAndUpdate(
      { _id: id },
      { $set: update },
      { returnDocument: "after" },
    );
    const count = await productsCollection().countDocuments({
      categoryId: id,
      status: "approved",
    });
    return toCategoryDto(updated, count);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ApiError(409, "SLUG_CONFLICT", "A category with this slug already exists.");
    }

    throw error;
  }
}

export async function deactivateCategory(id) {
  const current = await collection().findOne({ _id: id });
  if (!current) {
    throw new ApiError(404, "CATEGORY_NOT_FOUND", "Category not found.");
  }

  if (!current.isActive) {
    return toCategoryDto(current, 0);
  }

  const activeProducts = await productsCollection().countDocuments({
    categoryId: current._id,
    status: "approved",
  });

  if (activeProducts > 0) {
    throw new ApiError(
      409,
      "CATEGORY_IN_USE",
      "Category still has approved products and cannot be deactivated.",
    );
  }

  const updated = await collection().findOneAndUpdate(
    { _id: id },
    { $set: { isActive: false, updatedAt: new Date() } },
    { returnDocument: "after" },
  );

  return toCategoryDto(updated, 0);
}
