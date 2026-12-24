export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;

    if (details !== undefined) {
      this.details = details;
    }
  }
}

export function isDuplicateKeyError(error) {
  return Boolean(error && typeof error === "object" && error.code === 11000);
}

export function duplicateKeyFields(error) {
  if (!error || typeof error !== "object" || !error.keyPattern) {
    return [];
  }

  return Object.keys(error.keyPattern);
}
