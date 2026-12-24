/**
 * Resumable, idempotent migration of MongoDB product preview images from local
 * UPLOAD_DIR storage to ImgBB.
 *
 * Scope: productImages documents only. Private digital product files and their
 * storage are never read, uploaded, modified, moved, or deleted. Original
 * local image files are also preserved so rollback remains possible.
 *
 * Safety properties:
 *   - Dry-run by default: no ImgBB requests, no file writes, no MongoDB writes.
 *   - `--apply` is required to upload and update productImages metadata.
 *   - Before the first database update, a timestamped EJSON backup of all
 *     productImages documents is written and a persistent manifest is created.
 *   - Every upload is verified by downloading the canonical ImgBB direct URL
 *     and comparing byte length and SHA-256 with the local source.
 *   - Successful uploads are recorded in the manifest before MongoDB is
 *     updated, so a rerun reuses and verifies the uploaded URL instead of
 *     uploading the same image again.
 *   - Missing/unreadable sources and invalid metadata are reported explicitly
 *     with productId, imageId, and storageKey; valid images are still processed.
 *   - Retryable ImgBB network/timeout/5xx responses are retried with backoff.
 *   - Only targeted `$set` updates of ImgBB metadata are applied to
 *     productImages; existing fields such as storageKey are preserved.
 *
 * Usage (from apps/api or the repo root):
 *   npm run migrate:images:imgbb -w @pixelmart/api
 *   npm run migrate:images:imgbb:apply -w @pixelmart/api
 *   npm run migrate:images:imgbb:apply -w @pixelmart/api -- --work-dir <dir> --retries 3
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { BSON, MongoClient } from "mongodb";
import { COLLECTIONS } from "../src/db/collections.js";
import { validateImgBbConfig } from "../src/lib/storage/imgbb-config.js";
import {
  createImgBbClient,
  ImgBbUploadError,
  isValidImgBbDirectUrl,
} from "../src/lib/storage/imgbb-storage.js";
import {
  assertStorageKey,
  expectedContentType,
  storageAreaForKey,
} from "../src/lib/storage/storage-utils.js";
import { validateImageUpload } from "../src/lib/upload-validation.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORK_DIR = path.resolve(currentDir, "../.imgbb-migration");
const DEFAULT_UPLOAD_DIR = path.resolve(currentDir, "../.storage");
const AREA = "images";
const MANIFEST_VERSION = 1;

function idString(value) {
  return value === null || value === undefined ? "" : String(value);
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function timestampForFile(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function safeErrorMessage(error, fallback = "unknown error") {
  return error instanceof Error && error.message ? error.message : fallback;
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function issueFor(doc, status, reason, message) {
  return {
    status,
    reason,
    message,
    imageId: idString(doc?._id),
    productId: idString(doc?.productId),
    storageKey: typeof doc?.storageKey === "string" ? doc.storageKey : null,
  };
}

function hasValidImgBbMetadata(doc) {
  return (
    doc.provider === "imgbb" &&
    isValidImgBbDirectUrl(doc.url) &&
    typeof doc.providerId === "string" &&
    doc.providerId.length > 0 &&
    Number.isInteger(doc.width) &&
    doc.width > 0 &&
    Number.isInteger(doc.height) &&
    doc.height > 0
  );
}

/**
 * Read-only planning pass. Reads only the productImages collection and local
 * image files; performs no network, filesystem, or database writes.
 */
export async function buildImageMigrationPlan({ db, sourceDir }) {
  const sourceRoot = path.resolve(sourceDir);
  const documents = await db.collection(COLLECTIONS.productImages).find({}).toArray();
  const issues = [];
  const alreadyMigrated = [];
  const plan = [];
  const seenStorageKeys = new Map();

  for (const doc of documents) {
    const imageId = idString(doc._id);
    const productId = idString(doc.productId);

    if (!imageId) {
      issues.push(issueFor(doc, "invalid_metadata", "missing_image_id", "Image document is missing _id."));
      continue;
    }

    if (doc.url !== undefined || doc.provider !== undefined || doc.providerId !== undefined) {
      if (hasValidImgBbMetadata(doc)) {
        alreadyMigrated.push({ imageId, productId, url: doc.url, providerId: doc.providerId });
      } else {
        issues.push(
          issueFor(
            doc,
            "invalid_metadata",
            "existing_imgbb_metadata_invalid",
            "Document has incomplete or invalid ImgBB metadata; it was not overwritten.",
          ),
        );
      }
      continue;
    }

    let storageKey;
    try {
      storageKey = assertStorageKey(doc.storageKey);
      if (storageAreaForKey(storageKey) !== AREA) {
        issues.push(
          issueFor(
            doc,
            "invalid_metadata",
            "invalid_storage_key",
            "storageKey is not under the images/ prefix.",
          ),
        );
        continue;
      }
    } catch {
      issues.push(
        issueFor(
          doc,
          "missing_source",
          "missing_storage_key",
          "Document has no valid local storageKey; no source image can be read.",
        ),
      );
      continue;
    }

    if (seenStorageKeys.has(storageKey)) {
      issues.push(
        issueFor(
          doc,
          "invalid_metadata",
          "duplicate_storage_key",
          `storageKey is also used by image ${seenStorageKeys.get(storageKey)}; upload was skipped.`,
        ),
      );
      continue;
    }
    seenStorageKeys.set(storageKey, imageId);

    const extension = typeof doc.extension === "string" ? doc.extension : "";
    const expectedMime = expectedContentType(AREA, extension);
    if (!expectedMime) {
      issues.push(
        issueFor(doc, "invalid_metadata", "unsupported_extension", "Unsupported image extension."),
      );
      continue;
    }
    if (!storageKey.endsWith(`.${extension}`)) {
      issues.push(
        issueFor(
          doc,
          "invalid_metadata",
          "storage_key_extension_mismatch",
          "storageKey extension does not match metadata extension.",
        ),
      );
      continue;
    }
    if (doc.mimeType !== expectedMime) {
      issues.push(
        issueFor(doc, "invalid_metadata", "mime_type_mismatch", "mimeType does not match extension."),
      );
      continue;
    }
    if (!Number.isInteger(doc.sizeBytes) || doc.sizeBytes <= 0) {
      issues.push(
        issueFor(doc, "invalid_metadata", "invalid_size_metadata", "Invalid sizeBytes metadata."),
      );
      continue;
    }
    if (typeof doc.originalName !== "string" || doc.originalName.trim().length === 0) {
      issues.push(
        issueFor(doc, "invalid_metadata", "invalid_original_name", "Invalid originalName metadata."),
      );
      continue;
    }

    const filePath = path.resolve(sourceRoot, storageKey);
    if (!filePath.startsWith(sourceRoot + path.sep)) {
      issues.push(
        issueFor(
          doc,
          "invalid_metadata",
          "storage_key_outside_root",
          "storageKey resolves outside the source directory.",
        ),
      );
      continue;
    }

    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch (error) {
      const missing = error?.code === "ENOENT" || error?.code === "ENOTDIR";
      issues.push(
        issueFor(
          doc,
          "missing_source",
          missing ? "source_file_missing" : "source_file_unreadable",
          missing
            ? "Local source image file is missing."
            : "Local source image file is not readable.",
        ),
      );
      continue;
    }

    if (!fileStat.isFile()) {
      issues.push(
        issueFor(doc, "invalid_metadata", "source_not_regular_file", "Source path is not a file."),
      );
      continue;
    }
    if (fileStat.size !== doc.sizeBytes) {
      issues.push(
        issueFor(
          doc,
          "invalid_metadata",
          "source_size_mismatch",
          `Source size (${fileStat.size} bytes) does not match sizeBytes metadata (${doc.sizeBytes} bytes).`,
        ),
      );
      continue;
    }

    let bytes;
    try {
      bytes = await readFile(filePath);
    } catch {
      issues.push(
        issueFor(
          doc,
          "missing_source",
          "source_file_unreadable",
          "Local source image file could not be read.",
        ),
      );
      continue;
    }

    if (bytes.length !== doc.sizeBytes) {
      issues.push(
        issueFor(
          doc,
          "invalid_metadata",
          "source_size_mismatch",
          "Read byte length does not match sizeBytes metadata.",
        ),
      );
      continue;
    }

    let validated;
    try {
      validated = validateImageUpload(bytes, encodeURIComponent(doc.originalName));
    } catch (error) {
      issues.push(
        issueFor(
          doc,
          "invalid_metadata",
          "source_content_invalid",
          `Source failed image validation: ${safeErrorMessage(error)}`,
        ),
      );
      continue;
    }

    if (
      validated.extension !== extension ||
      validated.mimeType !== doc.mimeType ||
      validated.sizeBytes !== doc.sizeBytes
    ) {
      issues.push(
        issueFor(
          doc,
          "invalid_metadata",
          "source_metadata_mismatch",
          "Source file content metadata does not match stored metadata.",
        ),
      );
      continue;
    }

    plan.push(
      Object.freeze({
        objectId: doc._id,
        imageId,
        productId,
        storageKey,
        filePath,
        extension,
        mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes,
        originalName: doc.originalName,
        sha256: sha256(bytes),
      }),
    );
  }

  return {
    documents,
    plan,
    issues,
    alreadyMigrated,
    summary: {
      scannedImages: documents.length,
      plannedImages: plan.length,
      alreadyMigrated: alreadyMigrated.length,
      missingSources: issues.filter((issue) => issue.status === "missing_source").length,
      invalidImages: issues.filter((issue) => issue.status !== "missing_source").length,
      totalBytes: plan.reduce((total, item) => total + item.sizeBytes, 0),
    },
  };
}

function manifestFilePath(workDir) {
  return path.join(workDir, "manifest.json");
}

async function loadManifest(filePath, now) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        version: MANIFEST_VERSION,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        backups: [],
        entries: {},
      };
    }
    throw new Error("Migration manifest could not be read; refusing to continue.");
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Migration manifest is not valid JSON; refusing to continue.");
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== MANIFEST_VERSION ||
    !parsed.entries ||
    typeof parsed.entries !== "object" ||
    Array.isArray(parsed.entries)
  ) {
    throw new Error("Migration manifest has an unsupported shape; refusing to continue.");
  }

  return {
    version: MANIFEST_VERSION,
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : now.toISOString(),
    updatedAt: now.toISOString(),
    backups: Array.isArray(parsed.backups) ? parsed.backups : [],
    entries: parsed.entries,
  };
}

async function writeJsonAtomic(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  try {
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function persistManifest(manifest, filePath, now) {
  manifest.updatedAt = now.toISOString();
  await writeJsonAtomic(filePath, manifest);
}

async function writeBackupFile({ workDir, documents, now }) {
  const backupDir = path.join(workDir, "backups");
  await mkdir(backupDir, { recursive: true });
  const filePath = path.join(
    backupDir,
    `product-images-${timestampForFile(now)}-${randomUUID().slice(0, 8)}.json`,
  );
  const payload = {
    collection: COLLECTIONS.productImages,
    exportedAt: now.toISOString(),
    format: "MongoDB EJSON (canonical)",
    note: "Original productImages metadata captured before ImgBB migration updates.",
    documents,
  };
  await writeFile(
    filePath,
    `${BSON.EJSON.stringify(payload, { relaxed: false }, 2)}\n`,
    { flag: "wx" },
  );
  return filePath;
}

function isRetryable(error) {
  return Boolean(error && error.retryable === true);
}

async function withRetries(operation, { retries, retryDelayMs = 0, sleep = defaultSleep }) {
  let attempt = 0;
  for (;;) {
    try {
      return await operation(attempt + 1);
    } catch (error) {
      attempt += 1;
      if (!isRetryable(error) || attempt > retries) {
        throw error;
      }
      const delay = retryDelayMs * 2 ** (attempt - 1);
      if (delay > 0) {
        await sleep(delay);
      }
    }
  }
}

function normalizeUploadMetadata(result) {
  const url = typeof result?.url === "string" ? result.url.trim() : "";
  const providerId = typeof result?.providerId === "string" ? result.providerId.trim() : "";
  const width = Number(result?.width);
  const height = Number(result?.height);

  if (
    !isValidImgBbDirectUrl(url) ||
    !providerId ||
    providerId.length > 128 ||
    !Number.isInteger(width) ||
    width <= 0 ||
    width > 100_000 ||
    !Number.isInteger(height) ||
    height <= 0 ||
    height > 100_000
  ) {
    throw new ImgBbUploadError(
      "IMGBB_INVALID_RESPONSE",
      "ImgBB returned incomplete or invalid image metadata.",
    );
  }

  return {
    provider: "imgbb",
    url,
    providerId,
    width,
    height,
  };
}

function uploadFailureReason(error) {
  if (error instanceof ImgBbUploadError) {
    switch (error.code) {
      case "IMGBB_TIMEOUT":
        return "upload_timeout";
      case "IMGBB_NETWORK_ERROR":
        return "upload_network_error";
      case "IMGBB_API_ERROR":
        return "upload_rejected";
      case "IMGBB_INVALID_RESPONSE":
        return "invalid_provider_response";
      case "IMGBB_INVALID_IMAGE":
        return "invalid_source_image";
      default:
        return "upload_failed";
    }
  }
  return "upload_failed";
}

function safeUploadFailureMessage(error) {
  if (error instanceof ImgBbUploadError) {
    return error.message;
  }
  return "Upload to ImgBB failed.";
}

async function verifyRemoteImage({ client, item, url, retries, retryDelayMs, sleep }) {
  let downloaded;
  try {
    downloaded = await withRetries(() => client.downloadImage(url), {
      retries,
      retryDelayMs,
      sleep,
    });
  } catch (error) {
    return {
      ok: false,
      mismatch: false,
      reason:
        error instanceof ImgBbUploadError && error.code === "IMGBB_VERIFY_TIMEOUT"
          ? "verification_timeout"
          : "verification_failed",
      message:
        "Uploaded ImgBB image could not be downloaded for checksum verification; the manifest keeps the uploaded URL so a rerun can verify it without uploading again.",
    };
  }

  const bytes = Buffer.isBuffer(downloaded) ? downloaded : Buffer.from(downloaded ?? []);
  if (bytes.length !== item.sizeBytes || sha256(bytes) !== item.sha256) {
    return {
      ok: false,
      mismatch: true,
      reason: "verification_mismatch",
      message:
        "Downloaded ImgBB image byte length or SHA-256 does not match the local source; metadata was not updated.",
    };
  }

  return { ok: true };
}

function manifestUploadMatches(entry, item) {
  return (
    entry &&
    entry.imageId === item.imageId &&
    entry.storageKey === item.storageKey &&
    entry.sourceSha256 === item.sha256 &&
    entry.sizeBytes === item.sizeBytes &&
    isValidImgBbDirectUrl(entry.url) &&
    typeof entry.providerId === "string" &&
    entry.providerId.length > 0 &&
    Number.isInteger(entry.width) &&
    entry.width > 0 &&
    Number.isInteger(entry.height) &&
    entry.height > 0
  );
}

function resultBase(item) {
  return {
    imageId: item.imageId,
    productId: item.productId,
    storageKey: item.storageKey,
  };
}

function itemFailure(item, reason, message) {
  return {
    ...resultBase(item),
    status: "failed",
    reason,
    message,
  };
}

async function migrateItem({
  db,
  client,
  item,
  manifest,
  manifestPath,
  now,
  retries,
  retryDelayMs,
  sleep,
}) {
  const entryKey = item.imageId;
  let entry = manifest.entries[entryKey];
  let metadata = null;
  let reused = false;

  if (manifestUploadMatches(entry, item)) {
    const verification = await verifyRemoteImage({
      client,
      item,
      url: entry.url,
      retries,
      retryDelayMs,
      sleep,
    });

    if (verification.ok) {
      metadata = {
        provider: "imgbb",
        url: entry.url,
        providerId: entry.providerId,
        width: entry.width,
        height: entry.height,
      };
      reused = true;
    } else if (verification.mismatch) {
      // The manifest points at an upload whose bytes do not match this source.
      // Drop the recorded URL so this run uploads again instead of reusing it.
      manifest.entries[entryKey] = {
        imageId: item.imageId,
        productId: item.productId,
        storageKey: item.storageKey,
        sourceSha256: item.sha256,
        sizeBytes: item.sizeBytes,
        status: "failed",
        attempts: entry.attempts ?? 0,
        lastError: verification.reason,
        updatedAt: now.toISOString(),
      };
      await persistManifest(manifest, manifestPath, now);
      entry = manifest.entries[entryKey];
    } else {
      manifest.entries[entryKey] = {
        ...entry,
        status: "failed",
        lastError: verification.reason,
        updatedAt: now.toISOString(),
      };
      await persistManifest(manifest, manifestPath, now);
      return itemFailure(item, verification.reason, verification.message);
    }
  }

  if (!metadata) {
    let bytes;
    try {
      bytes = await readFile(item.filePath);
    } catch {
      return itemFailure(
        item,
        "source_unreadable",
        "Local source file could not be read during apply; no upload was attempted.",
      );
    }

    if (bytes.length !== item.sizeBytes || sha256(bytes) !== item.sha256) {
      return itemFailure(
        item,
        "source_changed",
        "Local source file changed after planning; no upload was attempted.",
      );
    }

    const previousAttempts = Number.isInteger(entry?.attempts) ? entry.attempts : 0;
    let uploaded;
    let uploadAttempts = 0;
    try {
      uploaded = await withRetries(
        async (attempt) => {
          uploadAttempts = attempt;
          return client.uploadImage({
            buffer: bytes,
            extension: item.extension,
            mimeType: item.mimeType,
            originalName: item.originalName,
          });
        },
        { retries, retryDelayMs, sleep },
      );
      metadata = normalizeUploadMetadata(uploaded);
    } catch (error) {
      const reason = uploadFailureReason(error);
      manifest.entries[entryKey] = {
        imageId: item.imageId,
        productId: item.productId,
        storageKey: item.storageKey,
        sourceSha256: item.sha256,
        sizeBytes: item.sizeBytes,
        status: "failed",
        attempts: previousAttempts + Math.max(1, uploadAttempts),
        lastError: reason,
        updatedAt: now.toISOString(),
      };
      await persistManifest(manifest, manifestPath, now).catch(() => undefined);
      return itemFailure(item, reason, safeUploadFailureMessage(error));
    }

    const verification = await verifyRemoteImage({
      client,
      item,
      url: metadata.url,
      retries,
      retryDelayMs,
      sleep,
    });

    if (!verification.ok) {
      manifest.entries[entryKey] = {
        ...metadata,
        imageId: item.imageId,
        productId: item.productId,
        storageKey: item.storageKey,
        sourceSha256: item.sha256,
        sizeBytes: item.sizeBytes,
        status: "failed",
        attempts: previousAttempts + Math.max(1, uploadAttempts),
        lastError: verification.reason,
        uploadedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      await persistManifest(manifest, manifestPath, now).catch(() => undefined);
      return itemFailure(item, verification.reason, verification.message);
    }

    manifest.entries[entryKey] = {
      ...metadata,
      imageId: item.imageId,
      productId: item.productId,
      storageKey: item.storageKey,
      sourceSha256: item.sha256,
      sizeBytes: item.sizeBytes,
      status: "uploaded",
      attempts: previousAttempts + Math.max(1, uploadAttempts),
      lastError: null,
      uploadedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    await persistManifest(manifest, manifestPath, now);
  }

  const currentEntry = manifest.entries[entryKey];
  const updatedEntry = {
    ...currentEntry,
    ...metadata,
    imageId: item.imageId,
    productId: item.productId,
    storageKey: item.storageKey,
    sourceSha256: item.sha256,
    sizeBytes: item.sizeBytes,
    provider: "imgbb",
    updatedAt: now.toISOString(),
  };

  try {
    const update = await db.collection(COLLECTIONS.productImages).updateOne(
      {
        _id: item.objectId,
        url: { $exists: false },
        provider: { $exists: false },
        providerId: { $exists: false },
      },
      {
        $set: {
          provider: "imgbb",
          url: metadata.url,
          providerId: metadata.providerId,
          width: metadata.width,
          height: metadata.height,
        },
      },
    );

    if (update.matchedCount === 1) {
      manifest.entries[entryKey] = {
        ...updatedEntry,
        status: "committed",
        lastError: null,
        committedAt: now.toISOString(),
      };
      await persistManifest(manifest, manifestPath, now);
      return {
        ...resultBase(item),
        status: reused ? "reused" : "uploaded",
        reason: reused ? "reused_verified_upload" : "verified",
        url: metadata.url,
        providerId: metadata.providerId,
      };
    }

    const current = await db
      .collection(COLLECTIONS.productImages)
      .findOne({ _id: item.objectId });
    if (current && hasValidImgBbMetadata(current)) {
      manifest.entries[entryKey] = {
        ...updatedEntry,
        status: "committed",
        lastError: null,
        committedAt: now.toISOString(),
      };
      await persistManifest(manifest, manifestPath, now);
      return {
        ...resultBase(item),
        status: "skipped",
        reason: "already_migrated",
        url: current.url,
        providerId: current.providerId,
      };
    }

    return itemFailure(
      item,
      "metadata_conflict",
      "Image metadata changed concurrently and was not overwritten; rerun to inspect.",
    );
  } catch {
    // Keep the verified upload in the manifest so a rerun can commit it
    // without uploading the image a second time.
    manifest.entries[entryKey] = {
      ...updatedEntry,
      status: "uploaded",
      lastError: "db_update_failed",
    };
    await persistManifest(manifest, manifestPath, now).catch(() => undefined);
    return itemFailure(
      item,
      "db_update_failed",
      "Verified ImgBB upload could not be saved to MongoDB; rerun to reuse the manifest upload.",
    );
  }
}

function buildCounts(plan, issues, results) {
  return {
    plannedImages: plan.length,
    uploaded: results.filter((result) => result.status === "uploaded").length,
    reused: results.filter((result) => result.status === "reused").length,
    skipped: results.filter((result) => result.status === "skipped").length,
    failed: results.filter((result) => result.status === "failed").length,
    missingSources: issues.filter((issue) => issue.status === "missing_source").length,
    invalidImages: issues.filter((issue) => issue.status !== "missing_source").length,
  };
}

async function writeReportFile({ workDir, report, now }) {
  const reportDir = path.join(workDir, "reports");
  await mkdir(reportDir, { recursive: true });
  const filePath = path.join(
    reportDir,
    `migration-report-${timestampForFile(now)}-${randomUUID().slice(0, 8)}.json`,
  );
  await writeFile(filePath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  return filePath;
}

/**
 * Runs the migration. Dry-run unless `apply: true`. Returns a structured report;
 * per-image upload/verification failures are reported rather than thrown.
 */
export async function migrateImagesToImgBb({
  db,
  sourceDir,
  workDir = DEFAULT_WORK_DIR,
  config,
  client,
  apply = false,
  retries = 2,
  retryDelayMs = 0,
  sleep = defaultSleep,
  now = () => new Date(),
  onProgress,
}) {
  const startedAt = now();
  const planning = await buildImageMigrationPlan({ db, sourceDir });
  const counts = buildCounts(planning.plan, planning.issues, []);

  if (!apply) {
    const report = {
      ok: planning.issues.length === 0,
      phase: "dry-run",
      applied: false,
      generatedAt: startedAt.toISOString(),
      summary: planning.summary,
      counts,
      issues: planning.issues,
      results: [],
      manifestFile: null,
      backupFiles: [],
      reportFile: null,
    };
    return report;
  }

  // ImgBB configuration is validated only after the complete read-only plan.
  const imgbbClient = client ?? createImgBbClient(validateImgBbConfig(config ?? {}));
  const resolvedWorkDir = path.resolve(workDir);
  const pathForManifest = manifestFilePath(resolvedWorkDir);
  const manifest = await loadManifest(pathForManifest, startedAt);
  const backupFiles = [];

  if (planning.plan.length > 0) {
    await mkdir(resolvedWorkDir, { recursive: true });
    const backupFile = await writeBackupFile({
      workDir: resolvedWorkDir,
      documents: planning.documents,
      now: startedAt,
    });
    backupFiles.push(backupFile);
    manifest.backups.push(backupFile);
    await persistManifest(manifest, pathForManifest, startedAt);
  }

  const results = [];
  for (const item of planning.plan) {
    let result;
    const itemNow = now();
    try {
      result = await migrateItem({
        db,
        client: imgbbClient,
        item,
        manifest,
        manifestPath: pathForManifest,
        now: itemNow,
        retries,
        retryDelayMs,
        sleep,
      });
    } catch {
      result = itemFailure(
        item,
        "unexpected_error",
        "Unexpected error while migrating this image; no local source or existing metadata was modified.",
      );
    }
    results.push(result);
    onProgress?.(result);
  }

  const finalCounts = buildCounts(planning.plan, planning.issues, results);
  const failures = results.filter((result) => result.status === "failed");
  const report = {
    ok: planning.issues.length === 0 && failures.length === 0,
    phase: "complete",
    applied: true,
    generatedAt: startedAt.toISOString(),
    summary: planning.summary,
    counts: finalCounts,
    issues: planning.issues,
    results,
    manifestFile: planning.plan.length > 0 ? pathForManifest : null,
    backupFiles,
    reportFile: null,
  };
  report.reportFile = await writeReportFile({ workDir: resolvedWorkDir, report, now: now() });
  return report;
}

function parseRetryCount(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 10) {
    throw new Error("--retries must be an integer between 0 and 10.");
  }
  return value;
}

function parseDelayMs(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 60_000) {
    throw new Error("--retry-delay-ms must be an integer between 0 and 60000.");
  }
  return value;
}

export function parseCliArgs(argv = []) {
  const options = {
    apply: false,
    workDir: DEFAULT_WORK_DIR,
    retries: 2,
    retryDelayMs: 1000,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") {
      options.apply = true;
    } else if (arg === "--dry-run" || arg === "--preflight") {
      options.apply = false;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--work-dir") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--work-dir requires a directory path.");
      }
      options.workDir = path.resolve(value);
      index += 1;
    } else if (arg === "--retries") {
      options.retries = parseRetryCount(argv[index + 1]);
      index += 1;
    } else if (arg === "--retry-delay-ms") {
      options.retryDelayMs = parseDelayMs(argv[index + 1]);
      index += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

function writeLine(stream, line = "") {
  stream.write(`${line}\n`);
}

const HELP_TEXT = `PixelMart product image migration to ImgBB

Usage:
  node scripts/migrate-images-to-imgbb.js [options]

Options:
  --dry-run            Read-only plan (default). No uploads, file writes, or DB writes.
  --apply              Upload images to ImgBB and update productImages metadata.
  --work-dir <dir>     Manifest/backup/report directory (default: apps/api/.imgbb-migration).
  --retries <n>        Retry count for retryable ImgBB errors (default: 2, max: 10).
  --retry-delay-ms <n> Base backoff delay in milliseconds (default: 1000).
  -h, --help           Show this help.

Environment:
  MONGODB_URI, MONGODB_DB_NAME   Target MongoDB database.
  UPLOAD_DIR                     Local source image directory (default: apps/api/.storage).
  IMGBB_API_KEY                  Required with --apply (server-only secret).
  IMGBB_BASE_URL                 Defaults to https://api.imgbb.com.
  IMGBB_TIMEOUT_MS               Defaults to 15000.
`;

function printReport(stream, report) {
  const { summary, counts } = report;

  if (!report.applied) {
    writeLine(stream, "Dry run (read-only): no ImgBB requests and no MongoDB writes were made.");
    writeLine(
      stream,
      `Scanned ${summary.scannedImages} product images: ${summary.plannedImages} planned for upload, ${summary.alreadyMigrated} already migrated, ${summary.missingSources} missing source(s), ${summary.invalidImages} invalid metadata.`,
    );
    if (report.issues.length > 0) {
      writeLine(stream, "Images needing attention (no changes made):");
      for (const issue of report.issues) {
        writeLine(
          stream,
          `  - image ${issue.imageId} (product ${issue.productId}, storageKey ${issue.storageKey ?? "none"}): ${issue.reason} - ${issue.message}`,
        );
      }
    }
    writeLine(stream, "Run with --apply to upload and persist ImgBB metadata (creates backup + manifest).");
    return;
  }

  writeLine(
    stream,
    `Migration complete: ${counts.uploaded} uploaded, ${counts.reused} reused from manifest, ${counts.skipped} skipped, ${counts.failed} failed of ${counts.plannedImages} planned product images.`,
  );
  writeLine(
    stream,
    `Scanned ${summary.scannedImages}: ${summary.alreadyMigrated} already migrated, ${summary.missingSources} missing source(s), ${summary.invalidImages} invalid metadata.`,
  );

  if (report.issues.length > 0) {
    writeLine(stream, "Images needing attention (not changed):");
    for (const issue of report.issues) {
      writeLine(
        stream,
        `  - image ${issue.imageId} (product ${issue.productId}, storageKey ${issue.storageKey ?? "none"}): ${issue.reason} - ${issue.message}`,
      );
    }
  }

  const failed = report.results.filter((result) => result.status === "failed");
  if (failed.length > 0) {
    writeLine(stream, "Failures (safe to rerun; manifest prevents duplicate uploads):");
    for (const result of failed) {
      writeLine(
        stream,
        `  - image ${result.imageId} (product ${result.productId}, storageKey ${result.storageKey}): ${result.reason} - ${result.message}`,
      );
    }
  }

  if (report.manifestFile) {
    writeLine(stream, `Manifest: ${report.manifestFile}`);
  }
  for (const backup of report.backupFiles) {
    writeLine(stream, `Backup: ${backup}`);
  }
  if (report.reportFile) {
    writeLine(stream, `Report: ${report.reportFile}`);
  }
}

function loadCliEnv() {
  const nodeEnv = typeof process.env.NODE_ENV === "string" ? process.env.NODE_ENV.trim() : "";
  const isVercel = process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV);
  if (nodeEnv !== "test" && nodeEnv !== "production" && !isVercel) {
    dotenv.config({ path: path.resolve(currentDir, "../.env"), quiet: true });
  }
  return process.env;
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = loadCliEnv() } = {},
) {
  try {
    const options = parseCliArgs(argv);
    if (options.help) {
      writeLine(stdout, HELP_TEXT);
      return 0;
    }

    if (!env.MONGODB_URI) {
      throw new Error("MONGODB_URI is required to read productImages metadata.");
    }

    let imgbbConfig = null;
    if (options.apply) {
      imgbbConfig = validateImgBbConfig(env);
      if (
        (typeof env.NODE_ENV === "string" && env.NODE_ENV.trim() === "production") &&
        imgbbConfig.IMGBB_BASE_URL !== "https://api.imgbb.com"
      ) {
        throw new Error("IMGBB_BASE_URL must be https://api.imgbb.com when NODE_ENV=production.");
      }
    }

    const sourceDir = path.resolve(env.UPLOAD_DIR || DEFAULT_UPLOAD_DIR);
    const databaseName = env.MONGODB_DB_NAME || "pixelmart";
    const mongo = new MongoClient(env.MONGODB_URI, {
      appName: "pixelmart-imgbb-image-migration",
      connectTimeoutMS: 15_000,
      serverSelectionTimeoutMS: 15_000,
    });

    writeLine(
      stdout,
      options.apply
        ? `APPLY mode: migrating productImages in database "${databaseName}" to ImgBB.`
        : `DRY-RUN mode: scanning productImages in database "${databaseName}" (no writes).`,
    );

    try {
      await mongo.connect();
      const db = mongo.db(databaseName);
      const report = await migrateImagesToImgBb({
        db,
        sourceDir,
        workDir: options.workDir,
        config: imgbbConfig,
        apply: options.apply,
        retries: options.retries,
        retryDelayMs: options.retryDelayMs,
        onProgress(result) {
          if (result && Object.prototype.hasOwnProperty.call(result, "imageId") && result.status) {
            writeLine(
              result.imageId
                ? `${result.status}: image ${result.imageId} (product ${result.productId})`
                : `${result.status}`,
            );
          }
        },
      });
      printReport(stdout, report);
      return report.ok ? 0 : 1;
    } finally {
      await mongo.close().catch(() => undefined);
    }
  } catch (error) {
    writeLine(stderr, `Image migration could not run: ${safeErrorMessage(error)}`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const exitCode = await runCli();
  process.exitCode = exitCode;
}
