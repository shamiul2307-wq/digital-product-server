import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError, duplicateKeyFields, isDuplicateKeyError } from "../../lib/api-error.js";
import { toObjectId } from "../../lib/mongo.js";
import { createFingerprint, createSort, findCursorPage } from "../../lib/pagination.js";
import { toIso } from "../../lib/serialize.js";
import { uniqueSlug } from "../../lib/slug.js";

const collection = () => getCollection(COLLECTIONS.sellerApplications);
const usersCollection = () => getCollection(COLLECTIONS.users);
const applicationSort = createSort("newest", "createdAt", -1);

const EDITABLE_STATUSES = ["pending", "rejected"];

export function toSellerApplicationDto(doc) {
  return {
    id: String(doc._id),
    userId: String(doc.userId),
    storeName: doc.storeName,
    slug: doc.slug,
    description: doc.description ?? "",
    status: doc.status,
    rejectionReason: doc.rejectionReason ?? null,
    submittedAt: toIso(doc.submittedAt),
    reviewedAt: toIso(doc.reviewedAt),
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

function mapDuplicateKey(error) {
  const fields = duplicateKeyFields(error);
  if (fields.includes("userId")) {
    return new ApiError(409, "APPLICATION_EXISTS", "This user already has a seller application.");
  }

  if (fields.includes("slug")) {
    return new ApiError(409, "SLUG_CONFLICT", "This store slug is already taken.");
  }

  return error;
}

function assertApplicationOwner(doc, actor) {
  if (actor.role === "admin") {
    return;
  }

  if (!doc.userId.equals(toObjectId(actor.id))) {
    throw new ApiError(403, "FORBIDDEN", "You do not have permission to access this application.");
  }
}

/**
 * Buyers submit a store application which starts in `pending`. Only an admin
 * review can approve (promoting the buyer to seller) or reject it with a reason.
 */
export async function createSellerApplication(actor, input) {
  const userId = toObjectId(actor.id);
  const applicant = await usersCollection().findOne({ _id: userId });
  if (!applicant) {
    throw new ApiError(422, "USER_NOT_FOUND", "The authenticated user does not exist.");
  }

  if (applicant.status !== "active") {
    throw new ApiError(403, "ACCOUNT_SUSPENDED", "Suspended users cannot apply for a store.");
  }

  if (applicant.role !== "buyer") {
    throw new ApiError(422, "ROLE_NOT_ALLOWED", "Only buyer accounts can apply for a store.");
  }

  const existing = await collection().findOne({ userId }, { projection: { _id: 1 } });
  if (existing) {
    throw new ApiError(409, "APPLICATION_EXISTS", "This user already has a seller application.");
  }

  const now = new Date();
  const doc = {
    userId,
    storeName: input.storeName,
    slug: await uniqueSlug(collection(), input.storeName),
    description: input.description ?? "",
    status: "pending",
    rejectionReason: null,
    submittedAt: now,
    reviewedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await collection().insertOne(doc);
    return toSellerApplicationDto({ ...doc, _id: result.insertedId });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw mapDuplicateKey(error);
    }

    throw error;
  }
}

export async function getMySellerApplication(actor) {
  const doc = await collection().findOne({ userId: toObjectId(actor.id) });
  return doc ? toSellerApplicationDto(doc) : null;
}

export async function listSellerApplications(query) {
  const filter = {};
  if (query.status) {
    filter.status = query.status;
  }
  const userId = query.userId ? toObjectId(query.userId, "userId") : null;
  if (userId) {
    filter.userId = userId;
  }

  const fingerprint = createFingerprint({
    status: query.status ?? null,
    userId: userId ? String(userId) : null,
  });

  return findCursorPage(collection(), {
    filter,
    sort: applicationSort,
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint,
    mapDoc: toSellerApplicationDto,
  });
}

export async function getSellerApplicationById(id, actor) {
  const doc = await collection().findOne({ _id: id });
  if (!doc) {
    throw new ApiError(404, "APPLICATION_NOT_FOUND", "Seller application not found.");
  }

  assertApplicationOwner(doc, actor);
  return toSellerApplicationDto(doc);
}

/**
 * Owners can revise pending applications and re-submit rejected ones (which
 * returns the application to `pending` and clears the previous rejection).
 */
export async function updateSellerApplication(id, actor, input) {
  const current = await collection().findOne({ _id: id });
  if (!current) {
    throw new ApiError(404, "APPLICATION_NOT_FOUND", "Seller application not found.");
  }

  if (!current.userId.equals(toObjectId(actor.id))) {
    throw new ApiError(403, "FORBIDDEN", "You can only edit your own seller application.");
  }

  if (!EDITABLE_STATUSES.includes(current.status)) {
    throw new ApiError(
      409,
      "APPLICATION_NOT_EDITABLE",
      "Only pending or rejected applications can be edited.",
    );
  }

  const now = new Date();
  const update = { updatedAt: now };

  if (input.storeName !== undefined && input.storeName !== current.storeName) {
    update.storeName = input.storeName;
    update.slug = await uniqueSlug(collection(), input.storeName, { excludeId: current._id });
  }

  if (input.description !== undefined) {
    update.description = input.description;
  }

  if (current.status === "rejected") {
    update.status = "pending";
    update.rejectionReason = null;
    update.submittedAt = now;
    update.reviewedAt = null;
  }

  try {
    const updated = await collection().findOneAndUpdate(
      { _id: id, userId: current.userId, status: { $in: EDITABLE_STATUSES } },
      { $set: update },
      { returnDocument: "after" },
    );

    if (!updated) {
      throw new ApiError(
        409,
        "APPLICATION_NOT_EDITABLE",
        "Only pending or rejected applications can be edited.",
      );
    }

    return toSellerApplicationDto(updated);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw mapDuplicateKey(error);
    }

    throw error;
  }
}

export async function reviewSellerApplication(id, input) {
  const current = await collection().findOne({ _id: id });
  if (!current) {
    throw new ApiError(404, "APPLICATION_NOT_FOUND", "Seller application not found.");
  }

  if (current.status !== "pending") {
    throw new ApiError(
      409,
      "APPLICATION_STATE_CONFLICT",
      "Only pending applications can be reviewed.",
    );
  }

  const now = new Date();

  if (input.decision === "reject") {
    const updated = await collection().findOneAndUpdate(
      { _id: id, status: "pending" },
      {
        $set: {
          status: "rejected",
          rejectionReason: input.reason,
          reviewedAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: "after" },
    );

    if (!updated) {
      throw new ApiError(
        409,
        "APPLICATION_STATE_CONFLICT",
        "Only pending applications can be reviewed.",
      );
    }

    return toSellerApplicationDto(updated);
  }

  const applicant = await usersCollection().findOne({ _id: current.userId });
  if (!applicant) {
    throw new ApiError(422, "USER_NOT_FOUND", "The application owner no longer exists.");
  }

  if (applicant.status !== "active") {
    throw new ApiError(409, "USER_SUSPENDED", "Suspended users cannot be approved as sellers.");
  }

  if (applicant.role !== "buyer") {
    throw new ApiError(409, "ROLE_NOT_ALLOWED", "Only buyer accounts can be promoted to sellers.");
  }

  const updated = await collection().findOneAndUpdate(
    { _id: id, status: "pending" },
    {
      $set: {
        status: "approved",
        rejectionReason: null,
        reviewedAt: now,
        updatedAt: now,
      },
    },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(
      409,
      "APPLICATION_STATE_CONFLICT",
      "Only pending applications can be reviewed.",
    );
  }

  const promotion = await usersCollection().updateOne(
    { _id: current.userId, role: "buyer", status: "active" },
    { $set: { role: "seller", updatedAt: now } },
  );

  if (promotion.modifiedCount !== 1) {
    await collection().updateOne(
      { _id: id, status: "approved" },
      {
        $set: {
          status: "pending",
          reviewedAt: null,
          updatedAt: new Date(),
        },
      },
    );

    throw new ApiError(
      409,
      "APPLICATION_STATE_CONFLICT",
      "The applicant's role changed while the application was being approved.",
    );
  }

  return toSellerApplicationDto(updated);
}
