export const IMGBB_DEFAULT_BASE_URL = "https://api.imgbb.com";
export const IMGBB_DEFAULT_TIMEOUT_MS = 15_000;
export const IMGBB_UPLOAD_PATH = "/1/upload";

const API_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function normalized(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Validates server-only ImgBB settings without ever including credential values
 * in the returned issues. The base URL defaults to the official API origin.
 */
export function imgbbConfigValidationIssues(source, { required = true } = {}) {
  const issues = [];
  const rawKey = source?.IMGBB_API_KEY;
  const key = normalized(rawKey);

  if (!key) {
    if (required) {
      issues.push({
        field: "IMGBB_API_KEY",
        message: "is required when STORAGE_DRIVER=imgbb",
      });
    }
  } else if (!API_KEY_PATTERN.test(key)) {
    issues.push({
      field: "IMGBB_API_KEY",
      message: "must be 16-128 letters, numbers, hyphens, or underscores",
    });
  }

  const rawBaseUrl = source?.IMGBB_BASE_URL;
  const baseUrl = normalized(rawBaseUrl);
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("invalid protocol");
      }
      if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error("unsupported url parts");
      }
    } catch {
      issues.push({
        field: "IMGBB_BASE_URL",
        message: "must be a valid http:// or https:// origin without credentials, query, or hash",
      });
    }
  }

  return issues;
}

/**
 * Returns frozen, trimmed ImgBB configuration or throws an error naming only
 * invalid fields. Credentials are never logged or embedded in error messages.
 */
export function validateImgBbConfig(source) {
  const issues = imgbbConfigValidationIssues(source, { required: true });
  if (issues.length > 0) {
    throw new Error(
      `Invalid ImgBB storage configuration: ${issues
        .map((issue) => `${issue.field}: ${issue.message}`)
        .join("; ")}`,
    );
  }

  const baseUrl = normalized(source.IMGBB_BASE_URL) || IMGBB_DEFAULT_BASE_URL;
  const timeoutMs = Number(source.IMGBB_TIMEOUT_MS ?? IMGBB_DEFAULT_TIMEOUT_MS);

  return Object.freeze({
    IMGBB_API_KEY: normalized(source.IMGBB_API_KEY),
    IMGBB_BASE_URL: new URL(baseUrl).origin,
    IMGBB_TIMEOUT_MS:
      Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 60_000
        ? timeoutMs
        : IMGBB_DEFAULT_TIMEOUT_MS,
  });
}
