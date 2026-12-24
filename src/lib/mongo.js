import { ObjectId } from "mongodb";
import { ApiError } from "./api-error.js";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

export function isObjectId(value) {
  return typeof value === "string" && OBJECT_ID_PATTERN.test(value);
}

export function toObjectId(value, field = "id") {
  if (value instanceof ObjectId) {
    return value;
  }

  if (!isObjectId(value)) {
    throw new ApiError(400, "INVALID_ID", `${field} must be a valid identifier.`);
  }

  return new ObjectId(value);
}

export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
