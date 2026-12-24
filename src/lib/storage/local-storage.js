import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertStorageKey,
  createStorageKey,
  StorageObjectNotFoundError,
  STORAGE_AREAS,
  STORAGE_KEY_PATTERN,
} from "./storage-utils.js";

/**
 * Local filesystem storage for development and tests. The root directory is
 * private to the API process and is never part of the public web root.
 */
export function createLocalStorageAdapter(uploadDir) {
  const root = path.resolve(uploadDir);

  function resolveStoredPath(storageKey) {
    assertStorageKey(storageKey);

    const resolved = path.resolve(root, storageKey);
    if (!resolved.startsWith(root + path.sep)) {
      throw new Error("Invalid storage key.");
    }

    return resolved;
  }

  async function ensureStorageReady() {
    await mkdir(root, { recursive: true });
    await Promise.all(
      STORAGE_AREAS.map((area) => mkdir(path.join(root, area), { recursive: true })),
    );

    const probePath = path.join(root, `.readiness-${randomUUID()}`);
    await writeFile(probePath, "ok", { flag: "wx" });
    await rm(probePath, { force: true });
  }

  async function checkStorageHealth() {
    try {
      await ensureStorageReady();
      return { ok: true, status: "ready" };
    } catch {
      return { ok: false, status: "unavailable" };
    }
  }

  async function saveStoredBuffer(area, extension, buffer) {
    const key = createStorageKey(area, extension);
    const target = resolveStoredPath(key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, buffer, { flag: "wx" });
    return key;
  }

  async function readStoredBuffer(storageKey) {
    try {
      return await readFile(resolveStoredPath(storageKey));
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new StorageObjectNotFoundError();
      }
      throw error;
    }
  }

  async function deleteStoredBuffer(storageKey) {
    if (typeof storageKey !== "string" || !STORAGE_KEY_PATTERN.test(storageKey)) {
      return;
    }

    await rm(resolveStoredPath(storageKey), { force: true }).catch(() => undefined);
  }

  return Object.freeze({
    driver: "local",
    resolveStoredPath,
    ensureStorageReady,
    checkStorageHealth,
    saveStoredBuffer,
    readStoredBuffer,
    deleteStoredBuffer,
  });
}
