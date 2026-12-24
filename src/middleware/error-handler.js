import { ZodError } from "zod";
import { ApiError, duplicateKeyFields, isDuplicateKeyError } from "../lib/api-error.js";

function isInvalidJson(error) {
  return (
    error instanceof SyntaxError &&
    error.status === 400 &&
    Object.prototype.hasOwnProperty.call(error, "body")
  );
}

function isPayloadTooLarge(error) {
  return Boolean(error && typeof error === "object" && error.type === "entity.too.large");
}

function isDatabaseUnavailable(error) {
  if (!error || typeof error !== "object") {
    return false;
  }

  return (
    error.name === "MongoServerSelectionError" ||
    error.name === "MongoNetworkError" ||
    error.name === "MongoNetworkTimeoutError" ||
    error.name === "MongoTopologyClosedError" ||
    error.name === "MongoPoolClosedError"
  );
}

function zodDetails(error) {
  return error.issues.map((issue) => ({
    path: issue.path.join(".") || "request",
    message: issue.message,
  }));
}

function normalizeError(error) {
  if (error instanceof ApiError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      details: error.details,
    };
  }

  if (error instanceof ZodError) {
    return {
      status: 422,
      code: "VALIDATION_ERROR",
      message: "Request validation failed.",
      details: zodDetails(error),
    };
  }

  if (isInvalidJson(error)) {
    return {
      status: 400,
      code: "INVALID_JSON",
      message: "Request body is not valid JSON.",
    };
  }

  if (isPayloadTooLarge(error)) {
    return {
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      message: "The uploaded content exceeds the maximum allowed size.",
    };
  }

  if (isDuplicateKeyError(error)) {
    const fields = duplicateKeyFields(error);
    return {
      status: 409,
      code: "DUPLICATE_RESOURCE",
      message: "A record with this unique value already exists.",
      details: fields.length > 0 ? [{ fields }] : undefined,
    };
  }

  if (isDatabaseUnavailable(error)) {
    return {
      status: 503,
      code: "DATABASE_UNAVAILABLE",
      message: "Database is temporarily unavailable.",
    };
  }

  return {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "An unexpected error occurred.",
  };
}

export function errorHandler(error, req, res, _next) {
  const normalized = normalizeError(error);
  const { status, code, message } = normalized;

  if (status >= 500) {
    req.log?.error({ err: error, status, code, requestId: req.id }, "Unhandled request error");
  } else {
    req.log?.warn({ status, code, requestId: req.id }, "Request rejected");
  }

  if (res.headersSent) {
    return;
  }

  const body = { code, message };
  if (normalized.details !== undefined) {
    body.details = normalized.details;
  }
  body.requestId = req.id;

  res.status(status).json({ error: body });
}
