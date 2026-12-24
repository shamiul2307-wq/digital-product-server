import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PDF_BYTES, PNG_BYTES } from "./helpers.js";
import { createLocalStorageAdapter } from "../src/lib/storage/local-storage.js";
import {
  StorageObjectNotFoundError,
  STORAGE_KEY_PATTERN,
} from "../src/lib/storage/storage-utils.js";

async function withTempDir(callback) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-local-storage-"));
  try {
    return await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

test("local adapter saves, reads, and deletes images and files under validated keys", async () => {
  await withTempDir(async (dir) => {
    const adapter = createLocalStorageAdapter(dir);

    const imageKey = await adapter.saveStoredBuffer("images", "png", PNG_BYTES);
    assert.match(imageKey, STORAGE_KEY_PATTERN);
    assert.match(imageKey, /^images\/[0-9a-f-]{36}\.png$/);
    assert.deepEqual(await adapter.readStoredBuffer(imageKey), PNG_BYTES);
    assert.deepEqual(await readFile(path.join(dir, imageKey)), PNG_BYTES);

    const fileKey = await adapter.saveStoredBuffer("files", "pdf", PDF_BYTES, {
      contentType: "application/pdf",
    });
    assert.match(fileKey, STORAGE_KEY_PATTERN);
    assert.match(fileKey, /^files\/[0-9a-f-]{36}\.pdf$/);
    assert.deepEqual(await adapter.readStoredBuffer(fileKey), PDF_BYTES);
    assert.equal(adapter.resolveStoredPath(fileKey), path.resolve(dir, fileKey));

    await adapter.deleteStoredBuffer(imageKey);
    assert.equal(await exists(path.join(dir, imageKey)), false);

    await adapter.deleteStoredBuffer(fileKey);
    assert.equal(await exists(path.join(dir, fileKey)), false);
  });
});

test("local adapter rejects invalid keys and never resolves outside its root", async () => {
  await withTempDir(async (dir) => {
    const adapter = createLocalStorageAdapter(path.join(dir, "root"));

    for (const key of [
      "../secret.png",
      "images/../secret.png",
      "files/not-a-uuid.pdf",
      "images/not-a-uuid.png",
      "other/00000000-0000-4000-8000-000000000000.png",
      "images/00000000-0000-4000-8000-000000000000.PNG",
    ]) {
      assert.throws(() => adapter.resolveStoredPath(key), /Invalid storage key/);
      await assert.rejects(adapter.readStoredBuffer(key), /Invalid storage key/);
    }

    await adapter.deleteStoredBuffer("../outside.png");
    await adapter.deleteStoredBuffer(null);

    await assert.rejects(
      adapter.saveStoredBuffer("other", "png", PNG_BYTES),
      /Invalid storage area/,
    );
    await assert.rejects(
      adapter.saveStoredBuffer("images", "../png", PNG_BYTES),
      /Invalid storage key/,
    );
    await assert.rejects(
      adapter.saveStoredBuffer("images", "PNG", PNG_BYTES),
      /Invalid storage key/,
    );
  });
});

test("local adapter reports missing objects with a stable not-found error", async () => {
  await withTempDir(async (dir) => {
    const adapter = createLocalStorageAdapter(dir);

    await assert.rejects(
      adapter.readStoredBuffer("images/00000000-0000-4000-8000-000000000000.png"),
      (error) => {
        assert.ok(error instanceof StorageObjectNotFoundError);
        assert.equal(error.code, "STORAGE_OBJECT_NOT_FOUND");
        assert.ok(!error.message.includes(dir));
        return true;
      },
    );
  });
});

test("local adapter health probe prepares directories and fails closed when the root is unusable", async () => {
  await withTempDir(async (dir) => {
    const uploadDir = path.join(dir, "storage");
    const adapter = createLocalStorageAdapter(uploadDir);

    assert.deepEqual(await adapter.checkStorageHealth(), { ok: true, status: "ready" });
    assert.equal((await stat(path.join(uploadDir, "images"))).isDirectory(), true);
    assert.equal((await stat(path.join(uploadDir, "files"))).isDirectory(), true);
    const entries = await (await import("node:fs/promises")).readdir(uploadDir);
    assert.ok(!entries.some((entry) => entry.startsWith(".readiness-")));

    const blocked = path.join(dir, "blocked");
    await writeFile(blocked, "not a directory");
    const brokenAdapter = createLocalStorageAdapter(blocked);

    assert.deepEqual(await brokenAdapter.checkStorageHealth(), {
      ok: false,
      status: "unavailable",
    });
    await assert.rejects(brokenAdapter.saveStoredBuffer("images", "png", PNG_BYTES));
  });
});
