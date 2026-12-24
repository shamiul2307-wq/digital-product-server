import { env } from "../config/env.js";
import { createCloudinaryStorageAdapter } from "./storage/cloudinary-storage.js";
import { createLocalStorageAdapter } from "./storage/local-storage.js";

const adapter =
  env.STORAGE_DRIVER === "cloudinary"
    ? createCloudinaryStorageAdapter(env)
    : createLocalStorageAdapter(env.UPLOAD_DIR);

/**
 * Resolves an on-disk path for the local development adapter only. Cloudinary
 * objects have no filesystem path and are never exposed by storage key.
 */
export function resolveStoredPath(storageKey) {
  if (typeof adapter.resolveStoredPath !== "function") {
    throw new Error("Resolved storage paths are only available for local storage.");
  }

  return adapter.resolveStoredPath(storageKey);
}

/**
 * Ensures the configured storage backend is ready. Local storage creates its
 * directories and performs a write/delete probe; Cloudinary verifies the
 * configured credentials with an authenticated ping.
 */
export function ensureStorageReady() {
  return adapter.ensureStorageReady();
}

/**
 * Non-throwing readiness wrapper that never leaks paths, public IDs, or
 * credentials.
 */
export function checkStorageHealth() {
  return adapter.checkStorageHealth();
}

/**
 * Writes bytes to a random storage key. The key is internal metadata and must
 * never be returned by any public API response.
 */
export function saveStoredBuffer(area, extension, buffer, options) {
  return adapter.saveStoredBuffer(area, extension, buffer, options);
}

export function readStoredBuffer(storageKey) {
  return adapter.readStoredBuffer(storageKey);
}

export async function deleteStoredBuffer(storageKey) {
  if (typeof storageKey !== "string") {
    return;
  }

  await adapter.deleteStoredBuffer(storageKey);
}
