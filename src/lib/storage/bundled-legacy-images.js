import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertStorageKey,
  StorageObjectNotFoundError,
  storageAreaForKey,
} from "./storage-utils.js";

// Immutable copies of the legacy product preview images that existed before the
// ImgBB cutover. Only `images/...` keys are accepted; private delivery files
// (`files/...`) are never bundled or read from this fallback.
const MODULE_ASSET_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../assets/legacy-preview-images",
);

function defaultRoots() {
  // Vercel Functions run with the project root as `process.cwd()`, while local
  // development/tests normally start inside `apps/api`. Include both roots so
  // the same fallback works in every runtime without assuming a cwd.
  return [...new Set([MODULE_ASSET_ROOT, path.resolve(process.cwd(), "assets/legacy-preview-images")])];
}

/**
 * Creates a read-only reader for bundled legacy preview images. The fallback is
 * deliberately limited to `images/` storage keys and resolved paths beneath the
 * configured roots; anything else is reported as not found.
 */
export function createBundledLegacyImageReader(roots = defaultRoots()) {
  const resolvedRoots = roots.map((root) => path.resolve(root));

  async function read(storageKey) {
    let key;
    try {
      key = assertStorageKey(storageKey);
    } catch {
      throw new StorageObjectNotFoundError();
    }

    if (storageAreaForKey(key) !== "images") {
      throw new StorageObjectNotFoundError();
    }

    for (const root of resolvedRoots) {
      const target = path.resolve(root, key);
      if (!target.startsWith(root + path.sep)) {
        continue;
      }

      try {
        return await readFile(target);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      }
    }

    throw new StorageObjectNotFoundError();
  }

  return Object.freeze({
    roots: Object.freeze(resolvedRoots),
    read,
  });
}

const bundledLegacyImages = createBundledLegacyImageReader();

export function readBundledLegacyImage(storageKey) {
  return bundledLegacyImages.read(storageKey);
}
