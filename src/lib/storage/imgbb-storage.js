import { IMGBB_UPLOAD_PATH, validateImgBbConfig } from "./imgbb-config.js";
import { validateImageUpload } from "../upload-validation.js";

const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_VERIFY_BYTES = 5 * 1024 * 1024;

/**
 * Safe, structured ImgBB failure. Messages never include the API key, request
 * URL credentials, or raw provider payloads.
 */
export class ImgBbUploadError extends Error {
  constructor(code, message, { retryable = false, status = null } = {}) {
    super(message);
    this.name = "ImgBbUploadError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

/**
 * Validates that a URL is a canonical ImgBB direct image URL. Thumbnail hosts,
 * viewer pages, non-HTTPS URLs, credentials, and query/fragment variants are
 * rejected so callers can safely use the URL as a product image source.
 */
export function isValidImgBbDirectUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return false;
  }

  if (parsed.hostname.toLowerCase() !== "i.ibb.co") {
    return false;
  }

  if (parsed.search || parsed.hash) {
    return false;
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length < 2) {
    return false;
  }

  // ImgBB direct image paths are /<short-id>/<file-name>. Reject thumbnail
  // paths if a provider ever returns them.
  return !segments.some((segment) => segment.toLowerCase() === "thumb");
}

function responseData(body) {
  if (!body || typeof body !== "object" || body.success !== true) {
    return null;
  }
  const data = body.data;
  if (!data || typeof data !== "object") {
    return null;
  }
  return data;
}

function normalizeUploadMetadata(data, fallbackMimeType) {
  const url = typeof data.url === "string" ? data.url.trim() : "";
  if (!isValidImgBbDirectUrl(url)) {
    throw new ImgBbUploadError(
      "IMGBB_INVALID_RESPONSE",
      "ImgBB did not return a valid direct image URL.",
    );
  }

  const providerId = typeof data.id === "string" ? data.id.trim() : "";
  if (!providerId || providerId.length > 128) {
    throw new ImgBbUploadError("IMGBB_INVALID_RESPONSE", "ImgBB response was missing an image id.");
  }

  const width = Number(data.width);
  const height = Number(data.height);
  if (
    !Number.isInteger(width) ||
    width <= 0 ||
    !Number.isInteger(height) ||
    height <= 0 ||
    width > 100_000 ||
    height > 100_000
  ) {
    throw new ImgBbUploadError(
      "IMGBB_INVALID_RESPONSE",
      "ImgBB response was missing valid image dimensions.",
    );
  }

  const mimeType =
    typeof data.image?.mime === "string" && ALLOWED_IMAGE_MIME_TYPES.has(data.image.mime)
      ? data.image.mime
      : fallbackMimeType;

  return Object.freeze({
    provider: "imgbb",
    url,
    providerId,
    width,
    height,
    mimeType,
  });
}

function classifyFetchError(error, timeoutMs) {
  if (
    error?.name === "TimeoutError" ||
    error?.name === "AbortError" ||
    error?.code === "ABORT_ERR"
  ) {
    return new ImgBbUploadError(
      "IMGBB_TIMEOUT",
      `ImgBB request did not finish within ${timeoutMs} ms.`,
      { retryable: true },
    );
  }

  return new ImgBbUploadError("IMGBB_NETWORK_ERROR", "Could not reach ImgBB.", {
    retryable: true,
  });
}

/**
 * Creates a minimal ImgBB HTTP client using native fetch/FormData/Blob. The API
 * key is sent only as a multipart form field on the backend request, never in
 * URLs, logs, or error messages.
 */
export function createImgBbClient(sourceConfig, { fetchImpl = globalThis.fetch } = {}) {
  const config = validateImgBbConfig(sourceConfig);
  const uploadUrl = `${config.IMGBB_BASE_URL}${IMGBB_UPLOAD_PATH}`;

  async function uploadImage({ buffer, extension, mimeType, originalName }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new ImgBbUploadError("IMGBB_INVALID_IMAGE", "The image is empty or invalid.");
    }

    let meta;
    try {
      meta = validateImageUpload(buffer, encodeURIComponent(originalName || `image.${extension}`));
    } catch {
      throw new ImgBbUploadError(
        "IMGBB_INVALID_IMAGE",
        "Product images must be JPG, PNG, or WebP files within the allowed size.",
      );
    }

    const expectedMime = mimeType || meta.mimeType;
    if (expectedMime !== meta.mimeType || !ALLOWED_IMAGE_MIME_TYPES.has(meta.mimeType)) {
      throw new ImgBbUploadError(
        "IMGBB_INVALID_IMAGE",
        "The image metadata does not match the uploaded bytes.",
      );
    }

    const form = new FormData();
    form.append("key", config.IMGBB_API_KEY);
    const filename = meta.originalName || `image.${meta.extension}`;
    form.append(
      "image",
      new Blob([buffer], { type: meta.mimeType }),
      filename,
    );
    form.append("name", filename);

    let response;
    try {
      response = await fetchImpl(uploadUrl, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(config.IMGBB_TIMEOUT_MS),
      });
    } catch (error) {
      throw classifyFetchError(error, config.IMGBB_TIMEOUT_MS);
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      throw new ImgBbUploadError("IMGBB_API_ERROR", "ImgBB rejected the image upload.", {
        retryable,
        status: response.status,
      });
    }

    const data = responseData(body);
    if (!data) {
      throw new ImgBbUploadError(
        "IMGBB_API_ERROR",
        "ImgBB returned an unsuccessful upload response.",
      );
    }

    return normalizeUploadMetadata(data, meta.mimeType);
  }

  async function downloadImage(url) {
    if (!isValidImgBbDirectUrl(url)) {
      throw new ImgBbUploadError("IMGBB_INVALID_URL", "Invalid ImgBB image URL.");
    }

    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(config.IMGBB_TIMEOUT_MS),
      });
    } catch (error) {
      const classified = classifyFetchError(error, config.IMGBB_TIMEOUT_MS);
      throw new ImgBbUploadError(
        classified.code === "IMGBB_TIMEOUT" ? "IMGBB_VERIFY_TIMEOUT" : "IMGBB_VERIFY_FAILED",
        "Could not fetch the uploaded ImgBB image for verification.",
        { retryable: classified.retryable },
      );
    }

    if (!response.ok) {
      throw new ImgBbUploadError("IMGBB_VERIFY_FAILED", "Uploaded ImgBB image is not accessible.", {
        retryable: response.status === 429 || response.status >= 500,
        status: response.status,
      });
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("image/")) {
      throw new ImgBbUploadError(
        "IMGBB_VERIFY_FAILED",
        "Uploaded ImgBB URL did not return an image.",
      );
    }

    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_VERIFY_BYTES) {
      throw new ImgBbUploadError("IMGBB_VERIFY_FAILED", "Uploaded ImgBB image is too large.");
    }

    let arrayBuffer;
    try {
      arrayBuffer = await response.arrayBuffer();
    } catch (error) {
      throw classifyFetchError(error, config.IMGBB_TIMEOUT_MS);
    }

    const bytes = Buffer.from(arrayBuffer);
    if (bytes.length === 0 || bytes.length > MAX_VERIFY_BYTES) {
      throw new ImgBbUploadError("IMGBB_VERIFY_FAILED", "Uploaded ImgBB image is empty or too large.");
    }

    return bytes;
  }

  return Object.freeze({
    uploadImage,
    downloadImage,
  });
}

/**
 * Image storage adapter backed by ImgBB. Only product images use this adapter;
 * private digital files stay on the existing local storage adapter.
 */
export function createImgBbStorageAdapter(sourceConfig, { client } = {}) {
  const config = validateImgBbConfig(sourceConfig);
  const imgbbClient = client ?? createImgBbClient(config);

  async function ensureStorageReady() {
    // Configuration is validated eagerly. ImgBB has no side-effect-free ping
    // endpoint; migration and upload verification perform the live request checks.
    validateImgBbConfig(config);
  }

  async function checkStorageHealth() {
    try {
      await ensureStorageReady();
      return { ok: true, status: "ready" };
    } catch {
      return { ok: false, status: "unavailable" };
    }
  }

  async function saveImage({ extension, buffer, mimeType, originalName }) {
    try {
      return await imgbbClient.uploadImage({ extension, buffer, mimeType, originalName });
    } catch (error) {
      if (error instanceof ImgBbUploadError) {
        throw error;
      }
      throw new ImgBbUploadError("IMGBB_UPLOAD_FAILED", "Upload to ImgBB failed.");
    }
  }

  async function verifyImage(url) {
    return imgbbClient.downloadImage(url);
  }

  return Object.freeze({
    driver: "imgbb",
    ensureStorageReady,
    checkStorageHealth,
    saveImage,
    verifyImage,
  });
}
