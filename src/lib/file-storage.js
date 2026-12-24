import { env } from "../config/env.js";
import { readBundledLegacyImage } from "./storage/bundled-legacy-images.js";
import { createImgBbStorageAdapter, isValidImgBbDirectUrl } from "./storage/imgbb-storage.js";
import { createLocalStorageAdapter } from "./storage/local-storage.js";
import {
  assertStorageKey,
  StorageObjectNotFoundError,
  storageAreaForKey,
} from "./storage/storage-utils.js";

// Private digital product files always stay on the existing local storage
// adapter so moving product preview images to ImgBB cannot affect them.
const localAdapter = createLocalStorageAdapter(env.UPLOAD_DIR);

// Product preview images use ImgBB in production and local disk in development/tests.
const imageAdapter =
  env.STORAGE_DRIVER === "imgbb"
    ? createImgBbStorageAdapter({
        IMGBB_API_KEY: env.IMGBB_API_KEY,
        IMGBB_BASE_URL: env.IMGBB_BASE_URL,
        IMGBB_TIMEOUT_MS: env.IMGBB_TIMEOUT_MS,
      })
    : localAdapter;

/**
 * Resolves an on-disk path for local storage. ImgBB objects have no filesystem
 * path and are never exposed by storage key.
 */
export function resolveStoredPath(storageKey) {
  return localAdapter.resolveStoredPath(storageKey);
}

/**
 * Ensures local storage (private files and local development images) is ready
 * and validates the ImgBB adapter configuration when it is selected.
 */
export async function ensureStorageReady() {
  await localAdapter.ensureStorageReady();
  if (imageAdapter !== localAdapter) {
    await imageAdapter.ensureStorageReady();
  }
}

/**
 * Non-throwing readiness wrapper that never leaks paths, public IDs, or
 * credentials.
 */
export async function checkStorageHealth() {
  const [local, images] = await Promise.all([
    localAdapter.checkStorageHealth(),
    imageAdapter === localAdapter
      ? Promise.resolve({ ok: true, status: "ready" })
      : imageAdapter.checkStorageHealth(),
  ]);

  return {
    ok: local.ok && images.ok,
    status: local.ok && images.ok ? "ready" : "unavailable",
  };
}

/**
 * Writes bytes to local storage under a random storage key. Used for private
 * product files (and legacy local development images/seed data). The key is
 * internal metadata and must never be returned by any public API response.
 */
export function saveStoredBuffer(area, extension, buffer, options) {
  return localAdapter.saveStoredBuffer(area, extension, buffer, options);
}

export function readStoredBuffer(storageKey) {
  return localAdapter.readStoredBuffer(storageKey);
}

/**
 * Reads a product preview image for the visibility-checked media route.
 *
 * Mutable uploads in UPLOAD_DIR always win. When a serverless deployment does
 * not contain the legacy `.storage/images` directory, the exact immutable
 * preview bytes shipped under `assets/legacy-preview-images` are used instead.
 * Keys under `files/` (private delivery files) are rejected before any fallback
 * lookup, so private storage behavior is unchanged.
 */
export async function readProductImageBuffer(storageKey) {
  let key;
  try {
    key = assertStorageKey(storageKey);
  } catch {
    throw new StorageObjectNotFoundError();
  }

  if (storageAreaForKey(key) !== "images") {
    throw new StorageObjectNotFoundError();
  }

  try {
    return await localAdapter.readStoredBuffer(key);
  } catch (error) {
    if (error?.code !== "STORAGE_OBJECT_NOT_FOUND") {
      throw error;
    }
  }

  return readBundledLegacyImage(key);
}

export async function deleteStoredBuffer(storageKey) {
  if (typeof storageKey !== "string") {
    return;
  }

  await localAdapter.deleteStoredBuffer(storageKey);
}

/**
 * Saves a validated product preview image using the configured image adapter.
 * Returns either a local `{ storageKey }` reference or canonical ImgBB
 * `{ provider, url, providerId, width, height, mimeType }` metadata.
 */
export async function saveProductImage({ extension, buffer, mimeType, originalName }) {
  if (imageAdapter.driver === "imgbb") {
    const uploaded = await imageAdapter.saveImage({
      extension,
      buffer,
      mimeType,
      originalName,
    });

    return {
      provider: "imgbb",
      url: uploaded.url,
      providerId: uploaded.providerId,
      width: uploaded.width,
      height: uploaded.height,
      mimeType: uploaded.mimeType,
    };
  }

  const storageKey = await localAdapter.saveStoredBuffer("images", extension, buffer);
  return { storageKey };
}

/**
 * Removes an image asset owned by a deleted product image document. ImgBB
 * assets are not deleted at runtime (no remote delete credentials are stored);
 * migrated/local images keep their local source untouched when an ImgBB URL is
 * present so rollback remains possible.
 */
export async function deleteProductImageAsset(doc) {
  if (!doc) {
    return;
  }

  if (isValidImgBbDirectUrl(doc.url)) {
    return;
  }

  if (typeof doc.storageKey === "string") {
    await localAdapter.deleteStoredBuffer(doc.storageKey);
  }
}
