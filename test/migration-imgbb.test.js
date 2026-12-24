import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import { BSON, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { COLLECTIONS } from "../src/db/collections.js";
import {
  ImgBbUploadError,
  isValidImgBbDirectUrl,
} from "../src/lib/storage/imgbb-storage.js";
import {
  buildImageMigrationPlan,
  migrateImagesToImgBb,
  parseCliArgs,
} from "../scripts/migrate-images-to-imgbb.js";
import { FakeImgBbClient } from "./fake-imgbb.js";
import { PDF_BYTES, PNG_BYTES } from "./helpers.js";

const mongo = await MongoMemoryServer.create({
  binary: { version: "7.0.28" },
  instance: { launchTimeout: 60_000 },
});
const mongoClient = new MongoClient(mongo.getUri());
await mongoClient.connect();
const db = mongoClient.db("pixelmart_migration_test");

after(async () => {
  await mongoClient.close();
  await mongo.stop();
});

beforeEach(async () => {
  await db.collection(COLLECTIONS.productImages).deleteMany({});
  await db.collection(COLLECTIONS.productFiles).deleteMany({});
});

function newStorageKey(area, extension) {
  return `${area}/${randomUUID()}.${extension}`;
}

function createDbProxy({ failNextUpdate = false } = {}) {
  const accessed = [];
  let shouldFail = failNextUpdate;

  return {
    accessed,
    collection(name) {
      accessed.push(name);
      if (name !== COLLECTIONS.productImages) {
        throw new Error(`Unexpected collection access: ${name}`);
      }
      const collection = db.collection(name);
      return {
        find: (...args) => collection.find(...args),
        findOne: (...args) => collection.findOne(...args),
        async updateOne(...args) {
          if (shouldFail) {
            shouldFail = false;
            throw new Error("simulated MongoDB update failure");
          }
          return collection.updateOne(...args);
        },
      };
    },
  };
}

async function writeSource(sourceDir, storageKey, bytes) {
  const filePath = path.join(sourceDir, storageKey);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, bytes);
  return filePath;
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function createFixture({ imageCount = 2, missingSource = false, alreadyMigrated = false } = {}) {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-imgbb-migration-src-"));
  const workDir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-imgbb-migration-work-"));
  const sellerId = new ObjectId();
  const productIds = [];
  const docs = [];
  const sourceFiles = new Map();
  const createdAt = new Date("2026-01-02T03:04:05.000Z");

  for (let index = 0; index < imageCount; index += 1) {
    const productId = new ObjectId();
    productIds.push(productId);
    const storageKey = newStorageKey("images", "png");
    const bytes =
      index === 0
        ? PNG_BYTES
        : Buffer.concat([PNG_BYTES, Buffer.from(`image-${index}`)]);
    const sourcePath = await writeSource(sourceDir, storageKey, bytes);
    const sourceStat = await stat(sourcePath);
    sourceFiles.set(storageKey, { path: sourcePath, bytes, mtimeMs: sourceStat.mtimeMs });
    docs.push({
      _id: new ObjectId(),
      productId,
      sellerId,
      storageKey,
      originalName: `preview-${index + 1}.png`,
      extension: "png",
      mimeType: "image/png",
      sizeBytes: bytes.length,
      alt: `Preview ${index + 1}`,
      createdAt,
      updatedAt: createdAt,
    });
  }

  if (alreadyMigrated) {
    const productId = new ObjectId();
    productIds.push(productId);
    docs.push({
      _id: new ObjectId(),
      productId,
      sellerId,
      provider: "imgbb",
      url: "https://i.ibb.co/existing1/existing.png",
      providerId: "existing1",
      width: 10,
      height: 10,
      originalName: "existing.png",
      extension: "png",
      mimeType: "image/png",
      sizeBytes: 10,
      alt: "Existing",
      createdAt,
      updatedAt: createdAt,
    });
  }

  let missingDoc = null;
  if (missingSource) {
    const productId = new ObjectId();
    productIds.push(productId);
    const storageKey = newStorageKey("images", "png");
    missingDoc = {
      _id: new ObjectId(),
      productId,
      sellerId,
      storageKey,
      originalName: "missing.png",
      extension: "png",
      mimeType: "image/png",
      sizeBytes: PNG_BYTES.length,
      alt: "Missing",
      createdAt,
      updatedAt: createdAt,
    };
    docs.push(missingDoc);
  }

  if (docs.length > 0) {
    await db.collection(COLLECTIONS.productImages).insertMany(docs);
  }

  const productFiles = [
    {
      _id: new ObjectId(),
      productId: productIds[0] ?? new ObjectId(),
      sellerId,
      storageKey: newStorageKey("files", "pdf"),
      originalName: "guide.pdf",
      extension: "pdf",
      mimeType: "application/pdf",
      sizeBytes: PDF_BYTES.length,
      createdAt,
      updatedAt: createdAt,
    },
  ];
  await db.collection(COLLECTIONS.productFiles).insertMany(productFiles);
  const fileBytes = PDF_BYTES;
  const filePath = await writeSource(sourceDir, productFiles[0].storageKey, fileBytes);

  const snapshotDocs = await db
    .collection(COLLECTIONS.productImages)
    .find({})
    .sort({ _id: 1 })
    .toArray();

  return {
    sourceDir,
    workDir,
    sellerId,
    productIds,
    docs,
    missingDoc,
    productFiles,
    filePath,
    fileBytes,
    sourceFiles,
    initialSnapshot: JSON.stringify(snapshotDocs),
    cleanup: () => rm(sourceDir, { recursive: true, force: true }),
    cleanupAll: async () => {
      await rm(sourceDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

async function withFixture(options, callback) {
  const fixture = await createFixture(options);
  try {
    return await callback(fixture);
  } finally {
    await fixture.cleanupAll();
  }
}

function imageDocsInDb() {
  return db.collection(COLLECTIONS.productImages).find({}).sort({ _id: 1 }).toArray();
}

function assertOnlyProductImagesAccessed(proxy) {
  assert.ok(proxy.accessed.length > 0);
  assert.ok(
    proxy.accessed.every((name) => name === COLLECTIONS.productImages),
    `unexpected collection access: ${proxy.accessed.join(", ")}`,
  );
}

async function assertSourceFilesUnchanged(fixture) {
  for (const [storageKey, source] of fixture.sourceFiles) {
    const fileStat = await stat(source.path);
    assert.equal(fileStat.size, source.bytes.length, `size changed for ${storageKey}`);
    assert.equal(fileStat.mtimeMs, source.mtimeMs, `mtime changed for ${storageKey}`);
    assert.deepEqual(await readFile(source.path), source.bytes);
  }
}

test("dry-run is read-only and reports missing sources with productId, imageId, and storageKey", async () => {
  await withFixture({ imageCount: 2, missingSource: true, alreadyMigrated: true }, async (fixture) => {
    const proxy = createDbProxy();
    const client = new FakeImgBbClient();
    const report = await migrateImagesToImgBb({
      db: proxy,
      sourceDir: fixture.sourceDir,
      workDir: fixture.workDir,
      client,
      apply: false,
    });

    assert.equal(report.ok, false);
    assert.equal(report.phase, "dry-run");
    assert.equal(report.applied, false);
    assert.deepEqual(report.summary, {
      scannedImages: 4,
      plannedImages: 2,
      alreadyMigrated: 1,
      missingSources: 1,
      invalidImages: 0,
      totalBytes: fixture.docs[0].sizeBytes + fixture.docs[1].sizeBytes,
    });
    assert.equal(report.counts.plannedImages, 2);
    assert.equal(report.counts.missingSources, 1);
    assert.deepEqual(report.results, []);
    assert.equal(report.manifestFile, null);
    assert.equal(report.reportFile, null);

    assert.equal(report.issues.length, 1);
    const issue = report.issues[0];
    assert.equal(issue.status, "missing_source");
    assert.equal(issue.reason, "source_file_missing");
    assert.equal(issue.productId, String(fixture.missingDoc.productId));
    assert.equal(issue.imageId, String(fixture.missingDoc._id));
    assert.equal(issue.storageKey, fixture.missingDoc.storageKey);

    // No upload, download, DB write, or work-directory artifacts.
    assert.equal(client.uploadCalls.length, 0);
    assert.equal(client.downloadCalls.length, 0);
    assertOnlyProductImagesAccessed(proxy);
    assert.equal(JSON.stringify(await imageDocsInDb()), fixture.initialSnapshot);
    assert.equal(await exists(path.join(fixture.workDir, "manifest.json")), false);
    assert.equal(await exists(path.join(fixture.workDir, "backups")), false);
    assert.equal(await exists(path.join(fixture.workDir, "reports")), false);
    await assertSourceFilesUnchanged(fixture);
    assert.deepEqual(await readFile(fixture.filePath), fixture.fileBytes);
  });
});

test("apply uploads and SHA-256 verifies images, writes backup/manifest/report, and preserves original metadata", async () => {
  await withFixture({ imageCount: 3 }, async (fixture) => {
    const proxy = createDbProxy();
    const client = new FakeImgBbClient({ width: 640, height: 480 });
    const report = await migrateImagesToImgBb({
      db: proxy,
      sourceDir: fixture.sourceDir,
      workDir: fixture.workDir,
      client,
      apply: true,
      retries: 0,
      retryDelayMs: 0,
    });

    assert.equal(report.ok, true);
    assert.equal(report.phase, "complete");
    assert.equal(report.applied, true);
    assert.deepEqual(report.issues, []);
    assert.deepEqual(report.summary, {
      scannedImages: 3,
      plannedImages: 3,
      alreadyMigrated: 0,
      missingSources: 0,
      invalidImages: 0,
      totalBytes: fixture.docs.reduce((total, doc) => total + doc.sizeBytes, 0),
    });
    assert.deepEqual(
      {
        plannedImages: report.counts.plannedImages,
        uploaded: report.counts.uploaded,
        reused: report.counts.reused,
        skipped: report.counts.skipped,
        failed: report.counts.failed,
      },
      { plannedImages: 3, uploaded: 3, reused: 0, skipped: 0, failed: 0 },
    );
    assert.equal(report.results.length, 3);
    assert.equal(client.uploadCalls.length, 3);
    assert.equal(client.downloadCalls.length, 3);
    assertOnlyProductImagesAccessed(proxy);

    const docsAfter = await imageDocsInDb();
    assert.equal(docsAfter.length, fixture.docs.length);
    for (const original of fixture.docs) {
      const result = report.results.find((item) => item.imageId === String(original._id));
      assert.ok(result);
      assert.equal(result.status, "uploaded");
      assert.equal(result.reason, "verified");
      assert.equal(result.productId, String(original.productId));
      assert.equal(result.storageKey, original.storageKey);
      assert.equal(isValidImgBbDirectUrl(result.url), true);

      const updated = docsAfter.find((doc) => doc._id.equals(original._id));
      assert.ok(updated);
      assert.equal(updated.provider, "imgbb");
      assert.equal(updated.url, result.url);
      assert.equal(updated.providerId, result.providerId);
      assert.equal(updated.width, 640);
      assert.equal(updated.height, 480);
      assert.equal(updated.storageKey, original.storageKey);
      assert.equal(updated.originalName, original.originalName);
      assert.equal(updated.extension, original.extension);
      assert.equal(updated.mimeType, original.mimeType);
      assert.equal(updated.sizeBytes, original.sizeBytes);
      assert.equal(updated.alt, original.alt);
      assert.deepEqual(updated.createdAt, original.createdAt);
      assert.deepEqual(updated.updatedAt, original.updatedAt);
      assert.deepEqual(Object.keys(updated).sort(), [
        ...Object.keys(original),
        "height",
        "provider",
        "providerId",
        "url",
        "width",
      ].sort());
    }

    // Private digital files and all local source files are untouched.
    const filesAfter = await db.collection(COLLECTIONS.productFiles).find({}).toArray();
    assert.deepEqual(filesAfter, fixture.productFiles);
    await assertSourceFilesUnchanged(fixture);
    assert.deepEqual(await readFile(fixture.filePath), fixture.fileBytes);

    // Backup is canonical EJSON of the pre-migration productImages documents.
    assert.equal(report.backupFiles.length, 1);
    const backupRaw = await readFile(report.backupFiles[0], "utf8");
    const backup = BSON.EJSON.parse(backupRaw, { relaxed: false });
    assert.equal(backup.collection, COLLECTIONS.productImages);
    assert.equal(backup.documents.length, fixture.docs.length);
    assert.equal(JSON.stringify(backup.documents), fixture.initialSnapshot);
    assert.ok(backup.documents.every((doc) => doc.provider === undefined && doc.url === undefined));
    assert.ok(backup.documents[0]._id instanceof ObjectId);

    // Manifest records verified and committed entries.
    const manifest = JSON.parse(await readFile(report.manifestFile, "utf8"));
    assert.equal(manifest.version, 1);
    assert.deepEqual(manifest.backups, report.backupFiles);
    for (const result of report.results) {
      const entry = manifest.entries[result.imageId];
      assert.ok(entry);
      assert.equal(entry.status, "committed");
      assert.equal(entry.url, result.url);
      assert.equal(entry.providerId, result.providerId);
      assert.equal(entry.storageKey, result.storageKey);
      assert.equal(entry.productId, result.productId);
      assert.match(entry.sourceSha256, /^[0-9a-f]{64}$/);
      assert.ok(entry.committedAt);
    }

    // Report file mirrors the returned report and contains no local absolute paths or secrets.
    const reportRaw = await readFile(report.reportFile, "utf8");
    const reportOnDisk = JSON.parse(reportRaw);
    assert.equal(reportOnDisk.counts.uploaded, 3);
    assert.equal(reportOnDisk.results.length, 3);
    assert.ok(!reportRaw.includes(fixture.sourceDir));
  });
});

test("rerun is idempotent: already migrated images are skipped without uploads or DB writes", async () => {
  await withFixture({ imageCount: 2 }, async (fixture) => {
    const client = new FakeImgBbClient();
    const first = await migrateImagesToImgBb({
      db: createDbProxy(),
      sourceDir: fixture.sourceDir,
      workDir: fixture.workDir,
      client,
      apply: true,
      retries: 0,
    });
    assert.equal(first.ok, true);
    assert.equal(client.uploadCalls.length, 2);

    const afterFirst = JSON.stringify(await imageDocsInDb());
    const manifestPath = path.join(fixture.workDir, "manifest.json");
    const manifestBefore = await readFile(manifestPath, "utf8");

    const proxy = createDbProxy();
    const second = await migrateImagesToImgBb({
      db: proxy,
      sourceDir: fixture.sourceDir,
      workDir: fixture.workDir,
      client,
      apply: true,
      retries: 0,
    });

    assert.equal(second.ok, true);
    assert.equal(second.phase, "complete");
    assert.deepEqual(second.summary, {
      scannedImages: 2,
      plannedImages: 0,
      alreadyMigrated: 2,
      missingSources: 0,
      invalidImages: 0,
      totalBytes: 0,
    });
    assert.equal(second.counts.uploaded, 0);
    assert.equal(second.counts.reused, 0);
    assert.equal(second.counts.failed, 0);
    assert.deepEqual(second.results, []);
    assert.deepEqual(second.backupFiles, []);
    assert.equal(second.manifestFile, null);
    assert.equal(client.uploadCalls.length, 2);
    assert.equal(client.downloadCalls.length, 2);
    assertOnlyProductImagesAccessed(proxy);
    assert.equal(JSON.stringify(await imageDocsInDb()), afterFirst);
    assert.equal(await readFile(manifestPath, "utf8"), manifestBefore);
    await assertSourceFilesUnchanged(fixture);
  });
});

test("retryable upload errors are retried, and a rerun completes only previously failed images", async () => {
  await withFixture({ imageCount: 2 }, async (fixture) => {
    const client = new FakeImgBbClient();
    const [firstDoc, secondDoc] = fixture.docs;
    client.uploadOutcomes = [
      // Image 1: retryable network failure once, then success.
      new ImgBbUploadError("IMGBB_NETWORK_ERROR", "Could not reach ImgBB.", {
        retryable: true,
      }),
      // Image 2: non-retryable API rejection on the first run? We want it to succeed,
      // so provide a function that succeeds normally.
      ({ buffer, extension, mimeType }) => {
        const providerId = "imgSecond";
        const url = `https://i.ibb.co/${providerId}/image.${extension}`;
        client.remote.set(url, Buffer.from(buffer));
        return { provider: "imgbb", url, providerId, width: 2, height: 2, mimeType };
      },
    ];

    const first = await migrateImagesToImgBb({
      db: createDbProxy(),
      sourceDir: fixture.sourceDir,
      workDir: fixture.workDir,
      client,
      apply: true,
      retries: 2,
      retryDelayMs: 0,
    });

    assert.equal(first.ok, true);
    assert.equal(first.counts.uploaded, 2);
    assert.equal(client.uploadCalls.length, 3, "one retry for the first image only");
    const firstResult = first.results.find((result) => result.imageId === String(firstDoc._id));
    assert.equal(firstResult.status, "uploaded");
    assert.equal(firstResult.reason, "verified");
    const manifest = JSON.parse(await readFile(first.manifestFile, "utf8"));
    assert.equal(manifest.entries[String(firstDoc._id)].attempts, 2);
    assert.equal(manifest.entries[String(secondDoc._id)].attempts, 1);

    // Second scenario: a non-retryable failure on one image, then resume.
    await db.collection(COLLECTIONS.productImages).deleteMany({});
    const resumeFixture = await createFixture({ imageCount: 2 });
    try {
      const resumeClient = new FakeImgBbClient();
      resumeClient.uploadOutcomes = [
        new ImgBbUploadError("IMGBB_API_ERROR", "ImgBB rejected the image upload.", {
          retryable: false,
          status: 400,
        }),
      ];

      const failedRun = await migrateImagesToImgBb({
        db: createDbProxy(),
        sourceDir: resumeFixture.sourceDir,
        workDir: resumeFixture.workDir,
        client: resumeClient,
        apply: true,
        retries: 2,
        retryDelayMs: 0,
      });

      assert.equal(failedRun.ok, false);
      assert.equal(failedRun.counts.uploaded, 1);
      assert.equal(failedRun.counts.failed, 1);
      assert.equal(resumeClient.uploadCalls.length, 2);
      const failure = failedRun.results.find((result) => result.status === "failed");
      assert.equal(failure.reason, "upload_rejected");
      assert.equal(failure.productId, String(resumeFixture.docs[0].productId));
      assert.ok(!failure.message.includes("data:"));
      const docsAfterFailure = await imageDocsInDb();
      const failedDoc = docsAfterFailure.find((doc) => doc._id.equals(resumeFixture.docs[0]._id));
      const succeededDoc = docsAfterFailure.find((doc) => doc._id.equals(resumeFixture.docs[1]._id));
      assert.equal(failedDoc.url, undefined);
      assert.equal(failedDoc.provider, undefined);
      assert.equal(succeededDoc.provider, "imgbb");
      assert.ok(isValidImgBbDirectUrl(succeededDoc.url));

      const resumed = await migrateImagesToImgBb({
        db: createDbProxy(),
        sourceDir: resumeFixture.sourceDir,
        workDir: resumeFixture.workDir,
        client: resumeClient,
        apply: true,
        retries: 0,
      });

      assert.equal(resumed.ok, true);
      assert.equal(resumed.summary.scannedImages, 2);
      assert.equal(resumed.summary.alreadyMigrated, 1);
      assert.equal(resumed.summary.plannedImages, 1);
      assert.equal(resumed.counts.uploaded, 1);
      assert.equal(resumed.results.length, 1);
      assert.equal(resumed.results[0].imageId, String(resumeFixture.docs[0]._id));
      assert.equal(resumeClient.uploadCalls.length, 3, "only the failed image was uploaded again");
      const docsAfterResume = await imageDocsInDb();
      assert.equal(docsAfterResume.length, 2);
      assert.ok(docsAfterResume.every((doc) => doc.provider === "imgbb" && doc.url));
    } finally {
      await resumeFixture.cleanupAll();
    }
  });
});

test("a DB update failure keeps the verified upload in the manifest and rerun reuses it without re-uploading", async () => {
  await withFixture({ imageCount: 1 }, async (fixture) => {
    const client = new FakeImgBbClient();
    const failingProxy = createDbProxy({ failNextUpdate: true });

    const first = await migrateImagesToImgBb({
      db: failingProxy,
      sourceDir: fixture.sourceDir,
      workDir: fixture.workDir,
      client,
      apply: true,
      retries: 0,
    });

    assert.equal(first.ok, false);
    assert.equal(first.counts.failed, 1);
    const failure = first.results[0];
    assert.equal(failure.reason, "db_update_failed");
    assert.equal(client.uploadCalls.length, 1);
    assert.equal(client.downloadCalls.length, 1);
    assertOnlyProductImagesAccessed(failingProxy);

    const docsAfterFailure = await imageDocsInDb();
    assert.equal(docsAfterFailure[0].url, undefined);
    assert.equal(docsAfterFailure[0].provider, undefined);

    const manifest = JSON.parse(await readFile(first.manifestFile, "utf8"));
    const entry = manifest.entries[failure.imageId];
    assert.equal(entry.status, "uploaded");
    assert.equal(entry.lastError, "db_update_failed");
    assert.ok(isValidImgBbDirectUrl(entry.url));
    assert.equal(client.uploadCalls.length, 1);
    assert.ok(client.remote.has(entry.url));

    const normalProxy = createDbProxy();
    const second = await migrateImagesToImgBb({
      db: normalProxy,
      sourceDir: fixture.sourceDir,
      workDir: fixture.workDir,
      client,
      apply: true,
      retries: 0,
    });

    assert.equal(second.ok, true);
    assert.equal(second.counts.uploaded, 0);
    assert.equal(second.counts.reused, 1);
    assert.equal(second.results.length, 1);
    assert.equal(second.results[0].status, "reused");
    assert.equal(second.results[0].reason, "reused_verified_upload");
    assert.equal(client.uploadCalls.length, 1, "verified manifest upload is never uploaded twice");
    assert.equal(client.downloadCalls.length, 2, "reused upload is re-verified before commit");

    const docsAfterResume = await imageDocsInDb();
    assert.equal(docsAfterResume[0].provider, "imgbb");
    assert.equal(docsAfterResume[0].url, entry.url);
    assert.equal(docsAfterResume[0].providerId, entry.providerId);
    assert.equal(docsAfterResume[0].width, entry.width);
    assert.equal(docsAfterResume[0].height, entry.height);

    const finalManifest = JSON.parse(await readFile(second.manifestFile, "utf8"));
    assert.equal(finalManifest.entries[failure.imageId].status, "committed");
    await assertSourceFilesUnchanged(fixture);
  });
});

test("checksum verification mismatch blocks DB updates and is reported safely", async () => {
  await withFixture({ imageCount: 1 }, async (fixture) => {
    const client = new FakeImgBbClient();
    client.downloadOutcomes = [Buffer.from("corrupted remote bytes")];

    const report = await migrateImagesToImgBb({
      db: createDbProxy(),
      sourceDir: fixture.sourceDir,
      workDir: fixture.workDir,
      client,
      apply: true,
      retries: 0,
    });

    assert.equal(report.ok, false);
    assert.equal(report.counts.uploaded, 0);
    assert.equal(report.counts.failed, 1);
    const failure = report.results[0];
    assert.equal(failure.reason, "verification_mismatch");
    assert.equal(failure.productId, String(fixture.docs[0].productId));
    assert.equal(failure.imageId, String(fixture.docs[0]._id));
    assert.equal(failure.storageKey, fixture.docs[0].storageKey);
    assert.ok(!failure.message.includes(fixture.sourceDir));

    const docsAfter = await imageDocsInDb();
    assert.equal(docsAfter[0].url, undefined);
    assert.equal(docsAfter[0].provider, undefined);
    assert.equal(JSON.stringify(docsAfter), fixture.initialSnapshot);

    const manifest = JSON.parse(await readFile(report.manifestFile, "utf8"));
    const entry = manifest.entries[failure.imageId];
    assert.equal(entry.status, "failed");
    assert.equal(entry.lastError, "verification_mismatch");
    assert.ok(isValidImgBbDirectUrl(entry.url));
    await assertSourceFilesUnchanged(fixture);
  });
});

test("a corrupt manifest fails closed before any upload or database write", async () => {
  await withFixture({ imageCount: 1 }, async (fixture) => {
    const manifestPath = path.join(fixture.workDir, "manifest.json");
    await writeFile(manifestPath, "{ not valid json", "utf8");
    const client = new FakeImgBbClient();

    await assert.rejects(
      migrateImagesToImgBb({
        db: createDbProxy(),
        sourceDir: fixture.sourceDir,
        workDir: fixture.workDir,
        client,
        apply: true,
      }),
      /manifest is not valid JSON/,
    );

    assert.equal(client.uploadCalls.length, 0);
    assert.equal(JSON.stringify(await imageDocsInDb()), fixture.initialSnapshot);
    assert.equal(await exists(path.join(fixture.workDir, "backups")), false);
    assert.equal(await readFile(manifestPath, "utf8"), "{ not valid json");
  });
});

test("plan reports invalid existing metadata instead of overwriting it and supports arbitrary image counts", async () => {
  await withFixture({ imageCount: 0 }, async (fixture) => {
    const productId = new ObjectId();
    const sellerId = new ObjectId();
    const invalidDoc = {
      _id: new ObjectId(),
      productId,
      sellerId,
      provider: "imgbb",
      url: "https://evil.example/not-imgbb.png",
      providerId: "bad",
      width: 1,
      height: 1,
      originalName: "bad.png",
      extension: "png",
      mimeType: "image/png",
      sizeBytes: 10,
      alt: "",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    // 25 valid legacy images proves the migration plan does not assume 18 images.
    const validDocs = [];
    for (let index = 0; index < 25; index += 1) {
      const storageKey = newStorageKey("images", "png");
      await writeSource(fixture.sourceDir, storageKey, PNG_BYTES);
      validDocs.push({
        _id: new ObjectId(),
        productId: new ObjectId(),
        sellerId,
        storageKey,
        originalName: `bulk-${index}.png`,
        extension: "png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES.length,
        alt: "",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
    await db.collection(COLLECTIONS.productImages).insertMany([invalidDoc, ...validDocs]);

    const plan = await buildImageMigrationPlan({ db, sourceDir: fixture.sourceDir });
    assert.equal(plan.summary.scannedImages, 26);
    assert.equal(plan.summary.plannedImages, 25);
    assert.equal(plan.summary.invalidImages, 1);
    assert.equal(plan.summary.missingSources, 0);
    assert.equal(plan.issues.length, 1);
    assert.equal(plan.issues[0].reason, "existing_imgbb_metadata_invalid");
    assert.equal(plan.issues[0].productId, String(productId));
    assert.equal(plan.issues[0].imageId, String(invalidDoc._id));
    assert.deepEqual(plan.alreadyMigrated, []);
  });
});

test("CLI argument parsing defaults to dry-run and validates options", () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.apply, false);
  assert.equal(defaults.retries, 2);
  assert.equal(defaults.retryDelayMs, 1000);
  assert.equal(defaults.help, false);
  assert.ok(defaults.workDir);

  assert.equal(parseCliArgs(["--preflight"]).apply, false);
  const apply = parseCliArgs([
    "--apply",
    "--work-dir",
    "some-dir",
    "--retries",
    "3",
    "--retry-delay-ms",
    "0",
  ]);
  assert.equal(apply.apply, true);
  assert.equal(apply.workDir, path.resolve("some-dir"));
  assert.equal(apply.retries, 3);
  assert.equal(apply.retryDelayMs, 0);

  assert.throws(() => parseCliArgs(["--unknown"]), /Unknown option/);
  assert.throws(() => parseCliArgs(["--retries", "-1"]), /--retries/);
  assert.throws(() => parseCliArgs(["--retries", "11"]), /--retries/);
  assert.throws(() => parseCliArgs(["--retry-delay-ms", "abc"]), /--retry-delay-ms/);
  assert.throws(() => parseCliArgs(["--work-dir"]), /--work-dir/);
});
