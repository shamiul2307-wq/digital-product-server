/**
 * Idempotent migration of MongoDB-referenced product preview images from local
 * UPLOAD_DIR storage to private Cloudinary storage.
 *
 * Scope: product images only. Private digital product files are intentionally
 * not touched; migrating them requires a separate approval and script change.
 *
 * Safety properties:
 *   - Complete read-only preflight (MongoDB reads + local file reads) before
 *     any Cloudinary request.
 *   - Existing storage keys are reused verbatim; MongoDB is never modified.
 *   - Deterministic private Cloudinary public IDs; uploads use overwrite=false.
 *   - Existing assets are verified byte-for-byte and skipped when matching;
 *     conflicting assets are never overwritten or deleted.
 *   - Every upload is verified using metadata, downloaded byte length, and
 *     SHA-256 before being reported as uploaded.
 *   - Local files are never deleted, moved, renamed, or overwritten.
 *   - Partial failures are reported and a rerun safely retries only work that
 *     is still needed.
 *
 * Usage (from apps/api or the repo root):
 *   npm run migrate:storage:cloudinary -w @pixelmart/api
 *   npm run migrate:storage:cloudinary -w @pixelmart/api -- --preflight
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { COLLECTIONS } from "../src/db/collections.js";
import { validateCloudinaryConfig } from "../src/lib/storage/cloudinary-config.js";
import {
  cloudinaryReferenceForStorageKey,
  createCloudinaryClient,
} from "../src/lib/storage/cloudinary-storage.js";
import {
  assertStorageKey,
  expectedContentType,
  storageAreaForKey,
} from "../src/lib/storage/storage-utils.js";
import { validateImageUpload } from "../src/lib/upload-validation.js";

const AREA = "images";
const LABEL = "image";

function idString(value) {
  return value === null || value === undefined ? "" : String(value);
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function safeErrorMessage(error) {
  return error instanceof Error ? error.message : "unknown error";
}

function addProductReferenceErrors({ product, imagesById, errors }) {
  const productId = idString(product._id);
  const ids = product.imageIds;

  if (!Array.isArray(ids)) {
    errors.push(`Product ${productId} has an invalid imageIds list.`);
    return;
  }

  const seen = new Set();
  for (const rawId of ids) {
    const id = idString(rawId);
    if (seen.has(id)) {
      errors.push(`Product ${productId} lists duplicate ${LABEL} reference ${id}.`);
      continue;
    }
    seen.add(id);

    const doc = imagesById.get(id);
    if (!doc) {
      errors.push(`Product ${productId} references missing ${LABEL} ${id}.`);
    } else if (idString(doc.productId) !== productId) {
      errors.push(`Product ${productId} references ${LABEL} ${id} belonging to another product.`);
    }
  }
}

function addImageReferenceErrors({ doc, productById, errors }) {
  const documentId = idString(doc._id);
  const productId = idString(doc.productId);
  const product = productById.get(productId);

  if (!product) {
    errors.push(`${LABEL} ${documentId} references missing product ${productId || "(none)"}.`);
    return;
  }

  if (idString(product.sellerId) !== idString(doc.sellerId)) {
    errors.push(`${LABEL} ${documentId} sellerId does not match product ${productId}.`);
  }

  const linkedIds = Array.isArray(product.imageIds)
    ? product.imageIds.map((id) => idString(id))
    : [];
  if (!linkedIds.includes(documentId)) {
    errors.push(`${LABEL} ${documentId} is not referenced by product ${productId}.imageIds.`);
  }
}

/**
 * Read-only preflight over MongoDB image metadata and local source files. No
 * Cloudinary client is created and no database or filesystem writes occur.
 */
export async function preflightStorageMigration({ db, sourceDir }) {
  const sourceRoot = path.resolve(sourceDir);
  const [products, images] = await Promise.all([
    db.collection(COLLECTIONS.products).find({}).toArray(),
    db.collection(COLLECTIONS.productImages).find({}).toArray(),
  ]);

  const errors = [];
  const productById = new Map(products.map((product) => [idString(product._id), product]));
  const imageById = new Map(images.map((image) => [idString(image._id), image]));

  for (const product of products) {
    addProductReferenceErrors({
      product,
      imagesById: imageById,
      errors,
    });

    if (product.coverImageId !== null && product.coverImageId !== undefined) {
      const coverId = idString(product.coverImageId);
      const cover = imageById.get(coverId);
      if (!cover) {
        errors.push(
          `Product ${idString(product._id)} coverImageId references missing image ${coverId}.`,
        );
      } else if (idString(cover.productId) !== idString(product._id)) {
        errors.push(
          `Product ${idString(product._id)} coverImageId references an image from another product.`,
        );
      } else if (
        !Array.isArray(product.imageIds) ||
        !product.imageIds.map(idString).includes(coverId)
      ) {
        errors.push(`Product ${idString(product._id)} coverImageId is not listed in imageIds.`);
      }
    }
  }

  const seenStorageKeys = new Map();
  const plan = [];

  for (const doc of images) {
    const documentId = idString(doc._id);
    const productId = idString(doc.productId);
    const prefix = `${LABEL} ${documentId}`;

    if (!documentId) {
      errors.push(`${LABEL} document is missing _id.`);
      continue;
    }

    addImageReferenceErrors({
      doc,
      productById,
      errors,
    });

    let storageKey;
    try {
      storageKey = assertStorageKey(doc.storageKey);
      if (storageAreaForKey(storageKey) !== AREA) {
        errors.push(`${prefix} storageKey is not under the ${AREA}/ prefix.`);
        continue;
      }
    } catch {
      errors.push(`${prefix} has an invalid storageKey.`);
      continue;
    }

    if (seenStorageKeys.has(storageKey)) {
      errors.push(`${prefix} duplicates storageKey used by ${seenStorageKeys.get(storageKey)}.`);
      continue;
    }
    seenStorageKeys.set(storageKey, prefix);

    const extension = typeof doc.extension === "string" ? doc.extension : "";
    const expectedMime = expectedContentType(AREA, extension);
    if (!expectedMime) {
      errors.push(`${prefix} has an unsupported image extension.`);
      continue;
    }
    if (!storageKey.endsWith(`.${extension}`)) {
      errors.push(`${prefix} storageKey extension does not match metadata extension.`);
      continue;
    }
    if (doc.mimeType !== expectedMime) {
      errors.push(`${prefix} mimeType does not match its extension.`);
      continue;
    }
    if (!Number.isInteger(doc.sizeBytes) || doc.sizeBytes <= 0) {
      errors.push(`${prefix} has invalid sizeBytes metadata.`);
      continue;
    }
    if (typeof doc.originalName !== "string" || doc.originalName.trim().length === 0) {
      errors.push(`${prefix} has invalid originalName metadata.`);
      continue;
    }

    const filePath = path.resolve(sourceRoot, storageKey);
    if (!filePath.startsWith(sourceRoot + path.sep)) {
      errors.push(`${prefix} storageKey resolves outside the source directory.`);
      continue;
    }

    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch {
      errors.push(`${prefix} source file is missing or unreadable.`);
      continue;
    }

    if (!fileStat.isFile()) {
      errors.push(`${prefix} source path is not a regular file.`);
      continue;
    }
    if (fileStat.size !== doc.sizeBytes) {
      errors.push(
        `${prefix} source size (${fileStat.size} bytes) does not match sizeBytes metadata (${doc.sizeBytes} bytes).`,
      );
      continue;
    }

    let bytes;
    try {
      bytes = await readFile(filePath);
    } catch {
      errors.push(`${prefix} source file could not be read.`);
      continue;
    }

    if (bytes.length !== doc.sizeBytes) {
      errors.push(`${prefix} read byte length does not match sizeBytes metadata.`);
      continue;
    }

    let validated;
    try {
      validated = validateImageUpload(bytes, encodeURIComponent(doc.originalName));
    } catch (error) {
      errors.push(`${prefix} failed content validation: ${safeErrorMessage(error)}`);
      continue;
    }

    if (
      validated.extension !== extension ||
      validated.mimeType !== doc.mimeType ||
      validated.sizeBytes !== doc.sizeBytes
    ) {
      errors.push(`${prefix} file content metadata does not match its stored metadata.`);
      continue;
    }

    plan.push(
      Object.freeze({
        area: AREA,
        label: LABEL,
        documentId,
        productId,
        storageKey,
        filePath,
        sizeBytes: doc.sizeBytes,
        mimeType: doc.mimeType,
        sha256: sha256(bytes),
      }),
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    plan,
    summary: {
      products: products.length,
      images: plan.length,
      total: plan.length,
      totalBytes: plan.reduce((total, item) => total + item.sizeBytes, 0),
    },
  };
}

function failure(item, reason, message) {
  return {
    area: item.area,
    documentId: item.documentId,
    productId: item.productId,
    storageKey: item.storageKey,
    status: "failed",
    reason,
    message,
  };
}

function assetMetadataMatches(item, reference, resource) {
  if (!resource || typeof resource !== "object") {
    return false;
  }

  if (
    resource.publicId !== reference.publicId ||
    resource.resourceType !== reference.resourceType ||
    resource.type !== reference.type
  ) {
    return false;
  }

  if (reference.resourceType === "image" && resource.format !== reference.format) {
    return false;
  }

  return Number(resource.bytes) === item.sizeBytes;
}

function downloadArguments(reference) {
  return {
    resourceType: reference.resourceType,
    type: reference.type,
    publicId: reference.publicId,
    format: reference.format,
  };
}

async function migrateImage({ client, prefix, item }) {
  const reference = cloudinaryReferenceForStorageKey(item.storageKey, prefix);

  let existingResource;
  try {
    existingResource = await client.getResource(reference);
  } catch {
    return failure(
      item,
      "remote_lookup_failed",
      "Could not inspect the destination asset; no upload was attempted.",
    );
  }

  if (existingResource) {
    if (!assetMetadataMatches(item, reference, existingResource)) {
      return failure(
        item,
        "existing_object_conflict",
        "Destination already exists with different metadata; it was not overwritten.",
      );
    }

    let existingBytes;
    try {
      existingBytes = Buffer.from(await client.download(downloadArguments(reference)));
    } catch {
      return failure(
        item,
        "existing_object_unreadable",
        "Existing destination asset could not be verified; it was not overwritten.",
      );
    }

    if (existingBytes.length !== item.sizeBytes || sha256(existingBytes) !== item.sha256) {
      return failure(
        item,
        "existing_object_conflict",
        "Destination already exists with different content; it was not overwritten.",
      );
    }

    return {
      area: item.area,
      documentId: item.documentId,
      productId: item.productId,
      storageKey: item.storageKey,
      status: "skipped",
      reason: "matching_object",
    };
  }

  let bytes;
  try {
    bytes = await readFile(item.filePath);
  } catch {
    return failure(item, "source_unreadable", "Source file could not be read during apply phase.");
  }

  if (bytes.length !== item.sizeBytes || sha256(bytes) !== item.sha256) {
    return failure(
      item,
      "source_changed",
      "Source file changed after preflight; no upload was attempted.",
    );
  }

  try {
    await client.upload({
      buffer: bytes,
      resourceType: reference.resourceType,
      type: reference.type,
      publicId: reference.publicId,
      format: reference.format,
      filename: reference.filename,
    });
  } catch {
    return failure(item, "upload_failed", "Upload to Cloudinary failed.");
  }

  let uploadedResource;
  try {
    uploadedResource = await client.getResource(reference);
  } catch {
    return failure(
      item,
      "verification_failed",
      "Uploaded asset metadata could not be verified; rerun to retry verification.",
    );
  }

  if (!assetMetadataMatches(item, reference, uploadedResource)) {
    return failure(
      item,
      "verification_failed",
      "Uploaded asset metadata does not match the local source; it was not overwritten or deleted.",
    );
  }

  let downloadedBytes;
  try {
    downloadedBytes = Buffer.from(await client.download(downloadArguments(reference)));
  } catch {
    return failure(
      item,
      "verification_failed",
      "Uploaded asset could not be downloaded for checksum verification; rerun to retry.",
    );
  }

  if (downloadedBytes.length !== item.sizeBytes || sha256(downloadedBytes) !== item.sha256) {
    return failure(
      item,
      "verification_failed",
      "Downloaded asset byte length or SHA-256 does not match the local source; it was not overwritten or deleted.",
    );
  }

  return {
    area: item.area,
    documentId: item.documentId,
    productId: item.productId,
    storageKey: item.storageKey,
    status: "uploaded",
    reason: "verified",
  };
}

function buildCounts(plan, results) {
  return {
    plannedImages: plan.length,
    plannedTotal: plan.length,
    uploaded: results.filter((result) => result.status === "uploaded").length,
    skipped: results.filter((result) => result.status === "skipped").length,
    failed: results.filter((result) => result.status === "failed").length,
  };
}

/**
 * Runs preflight, then (unless preflightOnly) migrates each planned image.
 * Returns a structured report and never throws for per-image failures.
 */
export async function migrateStorageToCloudinary({
  db,
  sourceDir,
  config,
  client,
  preflightOnly = false,
  onProgress,
}) {
  const preflight = await preflightStorageMigration({ db, sourceDir });

  if (!preflight.ok) {
    return {
      ok: false,
      phase: "preflight_failed",
      errors: preflight.errors,
      summary: preflight.summary,
      counts: buildCounts(preflight.plan, []),
      results: [],
    };
  }

  if (preflightOnly) {
    return {
      ok: true,
      phase: "preflight",
      errors: [],
      summary: preflight.summary,
      counts: buildCounts(preflight.plan, []),
      results: [],
    };
  }

  // Cloudinary configuration is validated only after the complete read-only preflight.
  const cloudinaryConfig = validateCloudinaryConfig(config);
  const cloudinaryClient = client ?? createCloudinaryClient(cloudinaryConfig);
  const prefix = cloudinaryConfig.CLOUDINARY_ASSET_PREFIX;
  const results = [];

  for (const item of preflight.plan) {
    let result;
    try {
      result = await migrateImage({ client: cloudinaryClient, prefix, item });
    } catch {
      result = failure(
        item,
        "unexpected_error",
        "Unexpected error while migrating this image; no local file or metadata was modified.",
      );
    }
    results.push(result);
    onProgress?.(result);
  }

  const counts = buildCounts(preflight.plan, results);
  return {
    ok: counts.failed === 0,
    phase: "complete",
    errors: results
      .filter((result) => result.status === "failed")
      .map((result) => `${result.area} ${result.documentId}: ${result.reason}`),
    summary: preflight.summary,
    counts,
    results,
  };
}

function writeLine(line = "") {
  process.stdout.write(`${line}\n`);
}

function printReport(report) {
  if (report.phase === "preflight_failed") {
    writeLine("Preflight failed; no Cloudinary requests were made and nothing was uploaded.");
    for (const error of report.errors) {
      writeLine(`  - ${error}`);
    }
    return;
  }

  if (report.phase === "preflight") {
    writeLine("Preflight succeeded (read-only). No Cloudinary requests were made.");
    writeLine(
      `Planned: ${report.counts.plannedImages} product images, ${report.summary.totalBytes} bytes.`,
    );
    return;
  }

  writeLine(
    `Migration complete: ${report.counts.uploaded} uploaded, ${report.counts.skipped} already matched/skipped, ${report.counts.failed} failed of ${report.counts.plannedTotal} planned product images.`,
  );

  const failed = report.results.filter((result) => result.status === "failed");
  if (failed.length > 0) {
    writeLine("Failures (safe to rerun; conflicting assets are never overwritten):");
    for (const result of failed) {
      writeLine(`  - ${result.area} ${result.documentId}: ${result.reason} - ${result.message}`);
    }
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  try {
    const { env } = await import("../src/config/env.js");
    if (!env.MONGODB_URI) {
      throw new Error("MONGODB_URI is required to read media metadata.");
    }

    const preflightOnly = argv.includes("--preflight");
    const config = preflightOnly ? env : validateCloudinaryConfig(env);
    const mongo = new MongoClient(env.MONGODB_URI, {
      appName: "pixelmart-storage-migration",
      connectTimeoutMS: 15_000,
      serverSelectionTimeoutMS: 15_000,
    });

    try {
      await mongo.connect();
      const db = mongo.db(env.MONGODB_DB_NAME);
      const report = await migrateStorageToCloudinary({
        db,
        sourceDir: env.UPLOAD_DIR,
        config,
        preflightOnly,
        onProgress(result) {
          if (result.status !== "failed") {
            writeLine(`${result.status}: ${result.area} ${result.documentId}`);
          }
        },
      });
      printReport(report);
      return report.ok ? 0 : 1;
    } finally {
      await mongo.close().catch(() => undefined);
    }
  } catch (error) {
    process.stderr.write(`Storage migration could not run: ${safeErrorMessage(error)}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const exitCode = await runCli();
  process.exitCode = exitCode;
}
