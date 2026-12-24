import { randomUUID } from "node:crypto";

export const STORAGE_AREAS = Object.freeze(["files", "images"]);
export const STORAGE_KEY_PATTERN = /^(files|images)\/[0-9a-f-]{36}\.[a-z0-9]{1,8}$/;
const EXTENSION_PATTERN = /^[a-z0-9]{1,8}$/;
const CONTENT_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

// Matches the formats accepted by upload-validation.js. Storage adapters use this
// to attach a trustworthy Content-Type without trusting client-provided headers.
const MIME_BY_EXTENSION = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
  zip: "application/zip",
  epub: "application/epub+zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  fig: "application/octet-stream",
  sketch: "application/octet-stream",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
});

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp"]);

export class StorageObjectNotFoundError extends Error {
  constructor() {
    super("Stored object was not found.");
    this.name = "StorageObjectNotFoundError";
    this.code = "STORAGE_OBJECT_NOT_FOUND";
  }
}

export function assertStorageKey(storageKey) {
  if (typeof storageKey !== "string" || !STORAGE_KEY_PATTERN.test(storageKey)) {
    throw new Error("Invalid storage key.");
  }

  return storageKey;
}

export function storageAreaForKey(storageKey) {
  assertStorageKey(storageKey);
  return storageKey.slice(0, storageKey.indexOf("/"));
}

export function createStorageKey(area, extension) {
  if (!STORAGE_AREAS.includes(area)) {
    throw new Error("Invalid storage area.");
  }

  if (typeof extension !== "string" || !EXTENSION_PATTERN.test(extension)) {
    throw new Error("Invalid storage key.");
  }

  return `${area}/${randomUUID()}.${extension}`;
}

export function contentTypeForExtension(extension) {
  if (typeof extension !== "string") {
    return "application/octet-stream";
  }

  return MIME_BY_EXTENSION[extension.toLowerCase()] ?? "application/octet-stream";
}

/**
 * Returns the expected MIME type for an allowed extension, or null when the
 * extension is not valid for that storage area.
 */
export function expectedContentType(area, extension) {
  if (typeof extension !== "string") {
    return null;
  }

  const normalized = extension.toLowerCase();
  const mimeType = MIME_BY_EXTENSION[normalized];
  if (!mimeType) {
    return null;
  }

  if (area === "images" && !IMAGE_EXTENSIONS.has(normalized)) {
    return null;
  }

  return mimeType;
}

export function resolveStorageContentType(extension, providedContentType) {
  if (
    typeof providedContentType === "string" &&
    providedContentType.length <= 127 &&
    CONTENT_TYPE_PATTERN.test(providedContentType)
  ) {
    return providedContentType;
  }

  return contentTypeForExtension(extension);
}
