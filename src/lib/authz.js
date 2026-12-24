import { ApiError } from "./api-error.js";

/** True when the actor's role is one of the allowed roles. */
export function hasRole(actor, roles) {
  return Boolean(actor && roles.includes(actor.role));
}

/** Role-only RBAC check (used by middleware and service-level guards). */
export function assertRole(
  actor,
  roles,
  message = "You do not have permission to perform this action.",
) {
  if (!hasRole(actor, roles)) {
    throw new ApiError(403, "FORBIDDEN", message);
  }
}

/** True when the resource's owner field matches the authenticated actor id. */
export function isOwner(actor, resource, ownerField = "userId") {
  if (!actor || !resource) {
    return false;
  }
  const ownerValue = resource[ownerField];
  if (ownerValue === undefined || ownerValue === null) {
    return false;
  }
  return String(ownerValue) === String(actor.id);
}

/**
 * Reusable ownership check. Admin bypass is opt-in through allowRoles so
 * buyer-only resources can never be opened up accidentally.
 */
export function assertOwnership(
  actor,
  resource,
  {
    ownerField = "userId",
    allowRoles = ["admin"],
    code = "FORBIDDEN",
    message = "You do not have permission to access this resource.",
  } = {},
) {
  if (allowRoles.length > 0 && hasRole(actor, allowRoles)) {
    return;
  }
  if (!isOwner(actor, resource, ownerField)) {
    throw new ApiError(403, code, message);
  }
}
