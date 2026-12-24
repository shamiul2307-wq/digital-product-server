import { ObjectId } from "mongodb";
import { fromNodeHeaders } from "better-auth/node";
import { getCollection } from "../config/database.js";
import { COLLECTIONS } from "../db/collections.js";
import { ApiError } from "../lib/api-error.js";
import { getAuth } from "../lib/auth.js";
import { assertOwnership, assertRole, hasRole, isOwner } from "../lib/authz.js";

export { assertOwnership, assertRole, hasRole, isOwner };

function unauthenticated() {
  return new ApiError(401, "UNAUTHENTICATED", "Authentication is required.");
}

function toActor(doc) {
  return {
    id: String(doc._id),
    email: doc.email,
    name: doc.name,
    role: doc.role,
    status: doc.status,
    image: doc.image ?? null,
    emailVerified: Boolean(doc.emailVerified),
  };
}

/**
 * Resolves the Better Auth session from the request cookie, then re-reads the
 * user document so role/status changes and deletions apply immediately.
 * Client-supplied identity (headers, body, query) is never trusted.
 * Returns null when there is no valid session; throws when suspended.
 */
export async function resolveOptionalRequestUser(req) {
  if (req.user) {
    return req.user;
  }

  const auth = getAuth();
  const sessionData = await auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
  });

  if (!sessionData?.session || !sessionData?.user) {
    return null;
  }

  const rawUserId = String(sessionData.user.id ?? "");

  if (!ObjectId.isValid(rawUserId)) {
    return null;
  }

  const user = await getCollection(COLLECTIONS.users).findOne({
    _id: new ObjectId(rawUserId),
  });

  if (!user) {
    return null;
  }

  if (user.status !== "active") {
    throw new ApiError(403, "ACCOUNT_SUSPENDED", "This account has been suspended.");
  }

  req.user = toActor(user);
  req.auth = {
    session: {
      id: String(sessionData.session.id),
      expiresAt: sessionData.session.expiresAt,
    },
  };

  return req.user;
}

async function resolveRequestUser(req) {
  const user = await resolveOptionalRequestUser(req);

  if (!user) {
    throw unauthenticated();
  }

  return user;
}

export async function verifyToken(req, _res, next) {
  try {
    await resolveRequestUser(req);
    next();
  } catch (error) {
    next(error);
  }
}

export function requireRole(...roles) {
  return async (req, _res, next) => {
    try {
      const user = await resolveRequestUser(req);
      assertRole(user, roles);
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Reusable resource-ownership middleware. Loads the resource, returns 404 when
 * it does not exist, then enforces owner equality (with optional admin bypass).
 * The loaded document is attached to `req[attachAs]` for the controller/service.
 */
export function requireOwnership({
  loadResource,
  ownerField = "userId",
  allowRoles = ["admin"],
  notFoundCode = "RESOURCE_NOT_FOUND",
  notFoundMessage = "Resource not found.",
  forbiddenCode = "FORBIDDEN",
  forbiddenMessage = "You do not have permission to access this resource.",
  attachAs = "resource",
}) {
  return async (req, _res, next) => {
    try {
      const resource = await loadResource(req);
      if (!resource) {
        throw new ApiError(404, notFoundCode, notFoundMessage);
      }
      assertOwnership(req.user, resource, {
        ownerField,
        allowRoles,
        code: forbiddenCode,
        message: forbiddenMessage,
      });
      req[attachAs] = resource;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export const verifyAdmin = requireRole("admin");
export const verifySeller = requireRole("seller");
export const verifyBuyer = requireRole("buyer");
