export const CLOUDINARY_CONFIG_FIELDS = Object.freeze([
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
]);

export const DEFAULT_CLOUDINARY_ASSET_PREFIX = "pixelmart";

const CLOUD_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
const API_KEY_PATTERN = /^[A-Za-z0-9_-]{6,128}$/;
const API_SECRET_PATTERN = /^[\x21-\x7e]{16,512}$/;
const ASSET_PREFIX_PATTERN = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const ASSET_PREFIX_MAX_LENGTH = 128;

function normalized(value) {
  return typeof value === "string" ? value.trim() : "";
}

function formatIssue(field, value) {
  if (field === "CLOUDINARY_CLOUD_NAME" && !CLOUD_NAME_PATTERN.test(value)) {
    return "must be a valid Cloudinary cloud name (1-63 letters, numbers, hyphens, or underscores)";
  }

  if (field === "CLOUDINARY_API_KEY" && !API_KEY_PATTERN.test(value)) {
    return "must be 6-128 letters, numbers, hyphens, or underscores";
  }

  if (field === "CLOUDINARY_API_SECRET" && !API_SECRET_PATTERN.test(value)) {
    return "must be 16-512 non-whitespace characters";
  }

  if (
    field === "CLOUDINARY_ASSET_PREFIX" &&
    (value.length > ASSET_PREFIX_MAX_LENGTH || !ASSET_PREFIX_PATTERN.test(value))
  ) {
    return "must be lowercase letters, numbers, hyphens, or underscores separated by single slashes (max 128 characters)";
  }

  return null;
}

/**
 * Validates the server-only Cloudinary settings without ever including their
 * values in the returned issues. The asset prefix is optional and defaults to
 * `pixelmart`, but a supplied prefix is always format-checked.
 */
export function cloudinaryConfigValidationIssues(source, { required = true } = {}) {
  const issues = [];

  for (const field of CLOUDINARY_CONFIG_FIELDS) {
    const raw = source?.[field];
    const value = normalized(raw);

    if (!value) {
      if (required) {
        issues.push({ field, message: "is required when STORAGE_DRIVER=cloudinary" });
      }
      continue;
    }

    const issue = formatIssue(field, value);
    if (issue) {
      issues.push({ field, message: issue });
    }
  }

  const prefix = normalized(source?.CLOUDINARY_ASSET_PREFIX);
  if (prefix) {
    const issue = formatIssue("CLOUDINARY_ASSET_PREFIX", prefix);
    if (issue) {
      issues.push({ field: "CLOUDINARY_ASSET_PREFIX", message: issue });
    }
  }

  return issues;
}

/**
 * Returns a frozen, trimmed Cloudinary configuration or throws an error that
 * names only invalid fields. Credentials are never logged or embedded in error
 * messages.
 */
export function validateCloudinaryConfig(source) {
  const issues = cloudinaryConfigValidationIssues(source, { required: true });
  if (issues.length > 0) {
    throw new Error(
      `Invalid Cloudinary storage configuration: ${issues
        .map((issue) => `${issue.field}: ${issue.message}`)
        .join("; ")}`,
    );
  }

  return Object.freeze({
    CLOUDINARY_CLOUD_NAME: normalized(source.CLOUDINARY_CLOUD_NAME),
    CLOUDINARY_API_KEY: normalized(source.CLOUDINARY_API_KEY),
    CLOUDINARY_API_SECRET: normalized(source.CLOUDINARY_API_SECRET),
    CLOUDINARY_ASSET_PREFIX:
      normalized(source.CLOUDINARY_ASSET_PREFIX) || DEFAULT_CLOUDINARY_ASSET_PREFIX,
  });
}
