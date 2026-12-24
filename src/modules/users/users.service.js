import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError, duplicateKeyFields, isDuplicateKeyError } from "../../lib/api-error.js";
import { escapeRegex, toObjectId } from "../../lib/mongo.js";
import { createFingerprint, createSort, findCursorPage } from "../../lib/pagination.js";
import { toIso } from "../../lib/serialize.js";

const collection = () => getCollection(COLLECTIONS.users);
const sessionsCollection = () => getCollection(COLLECTIONS.sessions);
const userSort = createSort("newest", "createdAt", -1);

export function toUserDto(doc) {
  return {
    id: String(doc._id),
    email: doc.email,
    name: doc.name,
    role: doc.role,
    status: doc.status,
    suspendedAt: toIso(doc.suspendedAt),
    suspensionReason: doc.suspensionReason ?? null,
    createdAt: toIso(doc.createdAt),
    updatedAt: toIso(doc.updatedAt),
  };
}

export async function createUser(input) {
  const now = new Date();
  const doc = {
    email: input.email,
    name: input.name,
    role: input.role,
    status: "active",
    emailVerified: false,
    image: null,
    suspendedAt: null,
    suspensionReason: null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await collection().insertOne(doc);
    return toUserDto({ ...doc, _id: result.insertedId });
  } catch (error) {
    if (isDuplicateKeyError(error) && duplicateKeyFields(error).includes("email")) {
      throw new ApiError(409, "EMAIL_CONFLICT", "A user with this email already exists.");
    }

    throw error;
  }
}

export async function listUsers(query) {
  const filter = {};

  if (query.q) {
    const pattern = new RegExp(escapeRegex(query.q), "i");
    filter.$or = [{ email: pattern }, { name: pattern }];
  }

  if (query.role) {
    filter.role = query.role;
  }

  if (query.status) {
    filter.status = query.status;
  }

  const fingerprint = createFingerprint({
    q: query.q ?? null,
    role: query.role ?? null,
    status: query.status ?? null,
  });

  return findCursorPage(collection(), {
    filter,
    sort: userSort,
    limit: query.limit,
    cursor: query.cursor,
    page: query.page,
    pageSize: query.pageSize,
    fingerprint,
    mapDoc: toUserDto,
  });
}

export async function getUserById(id) {
  const doc = await collection().findOne({ _id: id });

  if (!doc) {
    throw new ApiError(404, "USER_NOT_FOUND", "User not found.");
  }

  return toUserDto(doc);
}

export async function getCurrentUser(actorId) {
  return getUserById(toObjectId(actorId));
}

export async function updateUser(id, actor, input) {
  const target = await collection().findOne({ _id: id });

  if (!target) {
    throw new ApiError(404, "USER_NOT_FOUND", "User not found.");
  }

  const isSelf = target._id.equals(toObjectId(actor.id));

  if (isSelf && (input.role !== undefined || input.status !== undefined)) {
    throw new ApiError(
      403,
      "SELF_MODIFICATION_FORBIDDEN",
      "You cannot change your own role or account status.",
    );
  }

  if (input.role === "admin") {
    throw new ApiError(
      403,
      "ROLE_NOT_ALLOWED",
      "Administrator accounts are provisioned by operations, not through this endpoint.",
    );
  }

  const now = new Date();
  const update = { updatedAt: now };

  const removesActiveAdmin =
    target.role === "admin" &&
    target.status === "active" &&
    ((input.role !== undefined && input.role !== "admin") || input.status === "suspended");

  if (removesActiveAdmin) {
    const otherActiveAdmins = await collection().countDocuments({
      _id: { $ne: target._id },
      role: "admin",
      status: "active",
    });
    if (otherActiveAdmins === 0) {
      throw new ApiError(
        409,
        "LAST_ADMIN_PROTECTED",
        "The last active administrator cannot be demoted or suspended.",
      );
    }
  }

  if (input.name !== undefined) {
    update.name = input.name;
  }

  if (input.role !== undefined) {
    update.role = input.role;
  }

  if (input.status === "suspended") {
    update.status = "suspended";
    update.suspendedAt = now;
    update.suspensionReason = input.suspensionReason;
  } else if (input.status === "active") {
    update.status = "active";
    update.suspendedAt = null;
    update.suspensionReason = null;
  }

  const updated = await collection().findOneAndUpdate(
    { _id: id },
    { $set: update },
    { returnDocument: "after" },
  );

  if (!updated) {
    throw new ApiError(404, "USER_NOT_FOUND", "User not found.");
  }

  if (removesActiveAdmin) {
    // Re-check after the write so two concurrent demotions can never leave the
    // marketplace without an active administrator; roll back if they did.
    const remainingActiveAdmins = await collection().countDocuments({
      role: "admin",
      status: "active",
    });
    if (remainingActiveAdmins === 0) {
      await collection().updateOne(
        { _id: target._id },
        {
          $set: {
            role: target.role,
            status: target.status,
            suspendedAt: target.suspendedAt ?? null,
            suspensionReason: target.suspensionReason ?? null,
            updatedAt: new Date(),
          },
        },
      );
      throw new ApiError(
        409,
        "LAST_ADMIN_PROTECTED",
        "The last active administrator cannot be demoted or suspended.",
      );
    }
  }

  if (input.status === "suspended") {
    // Suspension takes effect immediately: every existing session for the user is revoked.
    await sessionsCollection().deleteMany({ userId: target._id });
  }

  return toUserDto(updated);
}
