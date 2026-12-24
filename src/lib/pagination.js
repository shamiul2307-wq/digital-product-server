import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { ApiError } from "./api-error.js";

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 50;

const CURSOR_ID_PATTERN = /^[0-9a-f]{24}$/i;
const STRING_SORT_FIELDS = new Set(["title", "slug"]);

function invalidCursor() {
  return new ApiError(
    400,
    "INVALID_CURSOR",
    "Pagination cursor is invalid or does not match this query.",
  );
}

function invalidPagination() {
  return new ApiError(
    422,
    "INVALID_PAGINATION",
    "Use either cursor pagination or page/pageSize pagination, not both.",
  );
}

export function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) {
    throw invalidCursor();
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.sort !== "string" ||
    typeof parsed.fp !== "string" ||
    !Object.prototype.hasOwnProperty.call(parsed, "k") ||
    typeof parsed.id !== "string" ||
    !CURSOR_ID_PATTERN.test(parsed.id)
  ) {
    throw invalidCursor();
  }

  return parsed;
}

export function createFingerprint(values) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 16);
}

/**
 * Keyset sort definition for cursor pagination.
 * Dates are detected by field name, string fields are explicitly whitelisted,
 * and every other sort field must be numeric.
 */
export function createSort(key, field, direction = -1) {
  const comparison = direction === 1 ? "$gt" : "$lt";
  const isDateField = field === "createdAt" || field === "updatedAt";
  const isStringField = STRING_SORT_FIELDS.has(field);

  return {
    key,
    mongoSort: { [field]: direction, _id: direction },
    cursorFrom(doc) {
      const value = doc[field];
      return { k: value instanceof Date ? value.toISOString() : value };
    },
    cursorFilter(cursor) {
      let value;

      if (isDateField) {
        value = new Date(cursor.k);
        if (typeof cursor.k !== "string" || Number.isNaN(value.getTime())) {
          throw invalidCursor();
        }
      } else if (isStringField) {
        value = cursor.k;
        if (typeof value !== "string") {
          throw invalidCursor();
        }
      } else {
        value = cursor.k;
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw invalidCursor();
        }
      }

      const id = new ObjectId(cursor.id);
      return {
        $or: [{ [field]: { [comparison]: value } }, { [field]: value, _id: { [comparison]: id } }],
      };
    },
  };
}

function isNumberedMode({ page, pageSize }) {
  return page !== undefined || pageSize !== undefined;
}

/** Metadata for an empty numbered page (used when a lookup filter short-circuits). */
export function emptyPageResult(query = {}) {
  const base = {
    data: [],
    pageInfo: { nextCursor: null, hasMore: false },
  };

  if (!isNumberedMode(query)) {
    return base;
  }

  const pageSize = query.pageSize ?? query.limit ?? DEFAULT_PAGE_LIMIT;
  const currentPage = query.page ?? 1;

  return {
    ...base,
    pagination: {
      totalItems: 0,
      currentPage,
      totalPages: 0,
      pageSize,
      hasNextPage: false,
      hasPreviousPage: currentPage > 1,
    },
  };
}

/**
 * Lists a collection with either:
 *   - cursor pagination (`cursor` + `limit`), returning `pageInfo`; or
 *   - numbered pagination (`page` + `pageSize`), returning `pagination` with
 *     totalItems/currentPage/totalPages/pageSize and `pageInfo`.
 * Supplying cursor together with page/pageSize is rejected.
 */
export async function findCursorPage(
  collection,
  { filter = {}, sort, limit, cursor, fingerprint, mapDoc, page, pageSize },
) {
  const numbered = isNumberedMode({ page, pageSize });
  if (cursor && numbered) {
    throw invalidPagination();
  }

  if (numbered) {
    const effectivePageSize = pageSize ?? limit ?? DEFAULT_PAGE_LIMIT;
    const currentPage = page ?? 1;
    const skip = (currentPage - 1) * effectivePageSize;

    const [docs, totalItems] = await Promise.all([
      collection.find(filter).sort(sort.mongoSort).skip(skip).limit(effectivePageSize).toArray(),
      collection.countDocuments(filter),
    ]);

    const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / effectivePageSize);
    return {
      data: docs.map(mapDoc),
      pageInfo: {
        nextCursor: null,
        hasMore: currentPage < totalPages,
      },
      pagination: {
        totalItems,
        currentPage,
        totalPages,
        pageSize: effectivePageSize,
        hasNextPage: currentPage < totalPages,
        hasPreviousPage: currentPage > 1,
      },
    };
  }

  const decoded = cursor ? decodeCursor(cursor) : null;

  if (decoded && (decoded.sort !== sort.key || decoded.fp !== fingerprint)) {
    throw invalidCursor();
  }

  const effectiveFilter = decoded ? { $and: [filter, sort.cursorFilter(decoded)] } : filter;

  const docs = await collection
    .find(effectiveFilter)
    .sort(sort.mongoSort)
    .limit(limit + 1)
    .toArray();

  const hasMore = docs.length > limit;
  const pageDocs = hasMore ? docs.slice(0, limit) : docs;
  const last = pageDocs.at(-1);

  return {
    data: pageDocs.map(mapDoc),
    pageInfo: {
      nextCursor:
        hasMore && last
          ? encodeCursor({
              v: 1,
              sort: sort.key,
              fp: fingerprint,
              ...sort.cursorFrom(last),
              id: String(last._id),
            })
          : null,
      hasMore,
    },
  };
}
