import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ObjectId } from "mongodb";
import { COLLECTIONS } from "../src/db/collections.js";
import { migrateStorageToCloudinary } from "../scripts/migrate-storage-to-cloudinary.js";
import { cloudinaryReferenceForStorageKey } from "../src/lib/storage/cloudinary-storage.js";
import { CLOUDINARY_TEST_CONFIG, FakeCloudinaryClient } from "./fake-cloudinary.js";
import { PDF_BYTES, PNG_BYTES } from "./helpers.js";

function newStorageKey(area, extension) {
  return `${area}/${randomUUID()}.${extension}`;
}

function metadataSnapshot({ products, images, files }) {
  return JSON.stringify({ products, images, files });
}

function createFakeDb({ products, images }) {
  const collections = new Map([
    [COLLECTIONS.products, products],
    [COLLECTIONS.productImages, images],
  ]);
  const accessed = [];

  return {
    accessed,
    collection(name) {
      accessed.push(name);
      if (!collections.has(name)) {
        throw new Error(`Unexpected collection access: ${name}`);
      }
      const docs = collections.get(name);
      return {
        find(filter = {}) {
          if (Object.keys(filter).length > 0) {
            throw new Error("Migration must only use unfiltered read-only queries.");
          }
          return { toArray: async () => docs };
        },
        // No insert/update/delete methods exist: any metadata write would throw.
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

async function createFixture() {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-cloudinary-migration-"));
  const sellerId = new ObjectId();
  const productA = new ObjectId();
  const productB = new ObjectId();
  const imageAId = new ObjectId();
  const imageBId = new ObjectId();
  const fileAId = new ObjectId();

  const imageAKey = newStorageKey("images", "png");
  const imageBKey = newStorageKey("images", "png");
  const fileAKey = newStorageKey("files", "pdf");

  const images = [
    {
      _id: imageAId,
      productId: productA,
      sellerId,
      storageKey: imageAKey,
      originalName: "cover-a.png",
      extension: "png",
      mimeType: "image/png",
      sizeBytes: PNG_BYTES.length,
    },
    {
      _id: imageBId,
      productId: productB,
      sellerId,
      storageKey: imageBKey,
      originalName: "cover-b.png",
      extension: "png",
      mimeType: "image/png",
      sizeBytes: PNG_BYTES.length,
    },
  ];

  // Digital product files remain in MongoDB and local storage untouched by the
  // image-only migration.
  const files = [
    {
      _id: fileAId,
      productId: productA,
      sellerId,
      storageKey: fileAKey,
      originalName: "guide-a.pdf",
      extension: "pdf",
      mimeType: "application/pdf",
      sizeBytes: PDF_BYTES.length,
    },
  ];

  const products = [
    {
      _id: productA,
      sellerId,
      imageIds: [imageAId],
      coverImageId: imageAId,
      fileIds: [fileAId],
    },
    {
      _id: productB,
      sellerId,
      imageIds: [imageBId],
      coverImageId: imageBId,
      fileIds: [],
    },
  ];

  const sourceBytes = new Map([
    [imageAKey, PNG_BYTES],
    [imageBKey, PNG_BYTES],
    [fileAKey, PDF_BYTES],
  ]);

  const sourceFiles = new Map();
  for (const [storageKey, bytes] of sourceBytes) {
    const filePath = await writeSource(sourceDir, storageKey, bytes);
    const fileStat = await stat(filePath);
    sourceFiles.set(storageKey, {
      filePath,
      bytes,
      mtimeMs: fileStat.mtimeMs,
    });
  }

  const data = { products, images, files };
  return {
    ...data,
    sourceDir,
    sourceFiles,
    db: createFakeDb(data),
    snapshot: metadataSnapshot(data),
    cleanup: () => rm(sourceDir, { recursive: true, force: true }),
  };
}

async function withFixture(callback) {
  const fixture = await createFixture();
  try {
    return await callback(fixture);
  } finally {
    await fixture.cleanup();
  }
}

async function assertSourcesUnchanged(fixture) {
  for (const [storageKey, source] of fixture.sourceFiles) {
    const fileStat = await stat(source.filePath);
    assert.equal(fileStat.size, source.bytes.length, `source size changed for ${storageKey}`);
    assert.equal(fileStat.mtimeMs, source.mtimeMs, `source mtime changed for ${storageKey}`);
    assert.deepEqual(await readFile(source.filePath), source.bytes);
  }
}

function assertMetadataUnchanged(fixture) {
  assert.equal(metadataSnapshot(fixture), fixture.snapshot);
}

function assertOnlyReadImageMetadata(fixture) {
  assert.ok(
    fixture.db.accessed.every(
      (name) => name === COLLECTIONS.products || name === COLLECTIONS.productImages,
    ),
  );
  assert.ok(!fixture.db.accessed.includes(COLLECTIONS.productFiles));
}

function imageById(fixture, id) {
  const doc = fixture.images.find((image) => String(image._id) === String(id));
  assert.ok(doc);
  return doc;
}

function referenceFor(doc, prefix = CLOUDINARY_TEST_CONFIG.CLOUDINARY_ASSET_PREFIX) {
  return cloudinaryReferenceForStorageKey(doc.storageKey, prefix);
}

test("preflight is read-only and full migration uploads and SHA-256 verifies only referenced product images", async () => {
  await withFixture(async (fixture) => {
    const client = new FakeCloudinaryClient();

    // Unreferenced local image bytes must be ignored. The referenced PDF is also
    // left alone because this migration is image-only.
    const extraImageKey = newStorageKey("images", "png");
    const extraImagePath = await writeSource(fixture.sourceDir, extraImageKey, PNG_BYTES);

    const preflight = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: {},
      client,
      preflightOnly: true,
    });

    assert.equal(preflight.ok, true);
    assert.equal(preflight.phase, "preflight");
    assert.deepEqual(preflight.errors, []);
    assert.deepEqual(preflight.counts, {
      plannedImages: 2,
      plannedTotal: 2,
      uploaded: 0,
      skipped: 0,
      failed: 0,
    });
    assert.deepEqual(preflight.summary, {
      products: 2,
      images: 2,
      total: 2,
      totalBytes: PNG_BYTES.length * 2,
    });
    assert.equal(client.calls.length, 0);
    assert.equal(client.objects.size, 0);
    assertOnlyReadImageMetadata(fixture);
    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);

    const progress = [];
    const report = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
      onProgress(result) {
        progress.push(result);
      },
    });

    assert.equal(report.ok, true);
    assert.equal(report.phase, "complete");
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.counts, {
      plannedImages: 2,
      plannedTotal: 2,
      uploaded: 2,
      skipped: 0,
      failed: 0,
    });
    assert.equal(report.results.length, 2);
    assert.equal(progress.length, 2);
    assert.equal(client.objects.size, 2);
    assert.equal(client.callsOfType("destroy").length, 0);
    assertOnlyReadImageMetadata(fixture);

    // No raw/digital file asset or unreferenced image is uploaded, and no local
    // bytes are modified or removed.
    assert.equal(
      client.callsOfType("upload").filter((call) => call.resourceType === "raw").length,
      0,
    );
    assert.equal(client.getAssetByStorageKey(extraImageKey), null);
    assert.equal(client.getAssetByStorageKey(fixture.files[0].storageKey), null);
    await access(extraImagePath);
    assert.deepEqual(await readFile(extraImagePath), PNG_BYTES);

    for (const result of report.results) {
      assert.equal(result.status, "uploaded");
      assert.equal(result.reason, "verified");
      assert.equal(result.area, "images");

      const doc = imageById(fixture, result.documentId);
      assert.equal(result.productId, String(doc.productId));
      assert.equal(result.storageKey, doc.storageKey);

      const reference = referenceFor(doc);
      assert.equal(reference.resourceType, "image");
      assert.equal(reference.type, "private");
      assert.equal(reference.format, "png");
      assert.ok(reference.publicId.startsWith("pixelmart/images/"));

      const asset = client.getAssetByStorageKey(doc.storageKey);
      assert.ok(asset);
      assert.equal(asset.resourceType, "image");
      assert.equal(asset.type, "private");
      assert.equal(asset.format, "png");
      assert.equal(asset.publicId, reference.publicId);
      assert.deepEqual(asset.body, PNG_BYTES);

      const callTypes = client.calls
        .filter((call) => call.publicId === reference.publicId)
        .map((call) => call.type);
      assert.deepEqual(callTypes, ["getResource", "upload", "getResource", "download"]);
    }

    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);
  });
});

test("migration honors a custom asset prefix and reruns skip matching assets without rewriting", async () => {
  await withFixture(async (fixture) => {
    const client = new FakeCloudinaryClient();
    const config = { ...CLOUDINARY_TEST_CONFIG, CLOUDINARY_ASSET_PREFIX: "tenant/alpha" };

    const first = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config,
      client,
    });
    assert.equal(first.ok, true);
    assert.equal(first.counts.uploaded, 2);
    assert.equal(client.callsOfType("upload").length, 2);

    for (const doc of fixture.images) {
      const reference = referenceFor(doc, "tenant/alpha");
      assert.ok(reference.publicId.startsWith("tenant/alpha/images/"));
      const asset = client.getAssetByStorageKey(doc.storageKey, "tenant/alpha");
      assert.ok(asset);
      assert.equal(asset.publicId, reference.publicId);
      assert.equal(client.getAssetByStorageKey(doc.storageKey, "pixelmart"), null);
    }

    const second = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config,
      client,
    });

    assert.equal(second.ok, true);
    assert.equal(second.phase, "complete");
    assert.deepEqual(second.counts, {
      plannedImages: 2,
      plannedTotal: 2,
      uploaded: 0,
      skipped: 2,
      failed: 0,
    });
    assert.ok(second.results.every((result) => result.status === "skipped"));
    assert.ok(second.results.every((result) => result.reason === "matching_object"));
    assert.equal(client.callsOfType("upload").length, 2);
    assert.equal(client.callsOfType("destroy").length, 0);
    assert.equal(client.objects.size, 2);

    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);
  });
});

test("partial upload failures are reported and a rerun completes only missing images", async () => {
  await withFixture(async (fixture) => {
    const client = new FakeCloudinaryClient();
    const [imageA, imageB] = fixture.images;
    const referenceA = referenceFor(imageA);
    const referenceB = referenceFor(imageB);
    client.failUploadPublicIds.add(referenceA.publicId);

    const first = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
    });

    assert.equal(first.ok, false);
    assert.equal(first.phase, "complete");
    assert.deepEqual(first.counts, {
      plannedImages: 2,
      plannedTotal: 2,
      uploaded: 1,
      skipped: 0,
      failed: 1,
    });
    const failures = first.results.filter((result) => result.status === "failed");
    assert.equal(failures.length, 1);
    assert.equal(failures[0].storageKey, imageA.storageKey);
    assert.equal(failures[0].reason, "upload_failed");
    assert.equal(failures[0].message, "Upload to Cloudinary failed.");
    assert.ok(!JSON.stringify(failures[0]).includes(referenceA.publicId));
    assert.ok(!JSON.stringify(failures[0]).includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET));
    assert.equal(first.errors.length, 1);
    assert.equal(client.objects.size, 1);
    assert.equal(client.getAssetByStorageKey(imageB.storageKey).publicId, referenceB.publicId);
    assert.equal(client.callsOfType("destroy").length, 0);

    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);

    client.failUploadPublicIds.clear();
    const second = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
    });

    assert.equal(second.ok, true);
    assert.deepEqual(second.counts, {
      plannedImages: 2,
      plannedTotal: 2,
      uploaded: 1,
      skipped: 1,
      failed: 0,
    });
    assert.equal(client.objects.size, 2);
    assert.equal(
      client.callsOfType("upload").filter((call) => call.publicId === referenceB.publicId).length,
      1,
      "an already uploaded image is never uploaded again",
    );
    assert.equal(
      client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId).length,
      2,
      "the failed upload attempt plus one successful retry",
    );
    assert.equal(client.callsOfType("destroy").length, 0);
    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);
  });
});

test("existing destination conflicts are reported and never overwritten or deleted", async (t) => {
  await t.test("different content with the same length is a content conflict", async () => {
    await withFixture(async (fixture) => {
      const client = new FakeCloudinaryClient();
      const [imageA, imageB] = fixture.images;
      const referenceA = referenceFor(imageA);
      const conflictingBytes = Buffer.alloc(PNG_BYTES.length, 0x42);
      client.seedByStorageKey(imageA.storageKey, { body: conflictingBytes });

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const report = await migrateStorageToCloudinary({
          db: fixture.db,
          sourceDir: fixture.sourceDir,
          config: CLOUDINARY_TEST_CONFIG,
          client,
        });

        assert.equal(report.ok, false);
        const failed = report.results.filter((result) => result.status === "failed");
        assert.equal(failed.length, 1);
        assert.equal(failed[0].storageKey, imageA.storageKey);
        assert.equal(failed[0].reason, "existing_object_conflict");
        assert.equal(report.counts.uploaded, attempt === 0 ? 1 : 0);
        assert.equal(report.counts.skipped, attempt === 0 ? 0 : 1);

        const stored = client.getAssetByStorageKey(imageA.storageKey);
        assert.deepEqual(stored.body, conflictingBytes);
        assert.equal(
          client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId)
            .length,
          0,
        );
      }

      assert.ok(client.getAssetByStorageKey(imageB.storageKey));
      assert.equal(client.callsOfType("destroy").length, 0);
      await assertSourcesUnchanged(fixture);
      assertMetadataUnchanged(fixture);
    });
  });

  await t.test(
    "metadata differences are detected before download and never overwritten",
    async () => {
      await withFixture(async (fixture) => {
        const client = new FakeCloudinaryClient();
        const [imageA, imageB] = fixture.images;
        const referenceA = referenceFor(imageA);
        const conflictingBytes = Buffer.alloc(PNG_BYTES.length - 1, 0x42);
        client.seedByStorageKey(imageA.storageKey, { body: conflictingBytes });

        const report = await migrateStorageToCloudinary({
          db: fixture.db,
          sourceDir: fixture.sourceDir,
          config: CLOUDINARY_TEST_CONFIG,
          client,
        });

        assert.equal(report.ok, false);
        const failure = report.results.find((result) => result.status === "failed");
        assert.equal(failure.storageKey, imageA.storageKey);
        assert.equal(failure.reason, "existing_object_conflict");
        assert.equal(
          client.callsOfType("download").filter((call) => call.publicId === referenceA.publicId)
            .length,
          0,
        );
        assert.equal(
          client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId)
            .length,
          0,
        );
        assert.deepEqual(client.getAssetByStorageKey(imageA.storageKey).body, conflictingBytes);
        assert.ok(client.getAssetByStorageKey(imageB.storageKey));
        assert.equal(client.callsOfType("destroy").length, 0);
        await assertSourcesUnchanged(fixture);
        assertMetadataUnchanged(fixture);
      });
    },
  );

  await t.test(
    "an unreadable existing destination is never overwritten and is retried safely",
    async () => {
      await withFixture(async (fixture) => {
        const client = new FakeCloudinaryClient();
        const [imageA, imageB] = fixture.images;
        const referenceA = referenceFor(imageA);
        client.seedByStorageKey(imageA.storageKey, { body: PNG_BYTES });
        client.failDownloadPublicIds.add(referenceA.publicId);

        const first = await migrateStorageToCloudinary({
          db: fixture.db,
          sourceDir: fixture.sourceDir,
          config: CLOUDINARY_TEST_CONFIG,
          client,
        });

        assert.equal(first.ok, false);
        const failure = first.results.find((result) => result.status === "failed");
        assert.equal(failure.storageKey, imageA.storageKey);
        assert.equal(failure.reason, "existing_object_unreadable");
        assert.equal(
          client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId)
            .length,
          0,
        );
        assert.ok(client.getAssetByStorageKey(imageB.storageKey));

        client.failDownloadPublicIds.clear();
        const second = await migrateStorageToCloudinary({
          db: fixture.db,
          sourceDir: fixture.sourceDir,
          config: CLOUDINARY_TEST_CONFIG,
          client,
        });

        assert.equal(second.ok, true);
        assert.deepEqual(second.counts, {
          plannedImages: 2,
          plannedTotal: 2,
          uploaded: 0,
          skipped: 2,
          failed: 0,
        });
        assert.equal(
          client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId)
            .length,
          0,
        );
        assert.equal(client.callsOfType("destroy").length, 0);
        await assertSourcesUnchanged(fixture);
        assertMetadataUnchanged(fixture);
      });
    },
  );
});

test("post-upload verification failures never delete or overwrite objects and reruns report conflicts", async () => {
  await withFixture(async (fixture) => {
    const client = new FakeCloudinaryClient();
    const [imageA, imageB] = fixture.images;
    const referenceA = referenceFor(imageA);
    client.truncateUploadPublicIds.add(referenceA.publicId);

    const first = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
    });

    assert.equal(first.ok, false);
    const failures = first.results.filter((result) => result.status === "failed");
    assert.equal(failures.length, 1);
    assert.equal(failures[0].storageKey, imageA.storageKey);
    assert.equal(failures[0].reason, "verification_failed");
    assert.equal(first.counts.uploaded, 1);
    assert.equal(client.callsOfType("destroy").length, 0);
    assert.equal(client.getAssetByStorageKey(imageA.storageKey).body.length, PNG_BYTES.length - 1);
    assert.deepEqual(client.getAssetByStorageKey(imageB.storageKey).body, PNG_BYTES);
    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);

    client.truncateUploadPublicIds.clear();
    const second = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
    });

    assert.equal(second.ok, false);
    const remaining = second.results.filter((result) => result.status === "failed");
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].storageKey, imageA.storageKey);
    assert.equal(remaining[0].reason, "existing_object_conflict");
    assert.equal(
      second.results.find((result) => result.storageKey === imageB.storageKey).status,
      "skipped",
    );
    assert.equal(client.getAssetByStorageKey(imageA.storageKey).body.length, PNG_BYTES.length - 1);
    assert.equal(
      client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId).length,
      1,
    );
    assert.equal(client.callsOfType("destroy").length, 0);
    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);
  });
});

test("uploaded metadata mismatches fail verification without deletion and rerun skips once corrected", async () => {
  await withFixture(async (fixture) => {
    const client = new FakeCloudinaryClient();
    const [imageA, imageB] = fixture.images;
    const referenceA = referenceFor(imageA);
    const referenceB = referenceFor(imageB);
    client.uploadMetadataOverrides.set(referenceA.publicId, { bytes: PNG_BYTES.length + 5 });

    const first = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
    });

    assert.equal(first.ok, false);
    const failure = first.results.find((result) => result.status === "failed");
    assert.equal(failure.storageKey, imageA.storageKey);
    assert.equal(failure.reason, "verification_failed");
    assert.equal(client.callsOfType("destroy").length, 0);
    assert.deepEqual(client.getAssetByStorageKey(imageA.storageKey).body, PNG_BYTES);
    assert.equal(
      client.callsOfType("download").filter((call) => call.publicId === referenceA.publicId).length,
      0,
      "metadata verification fails before downloading bytes",
    );
    assert.ok(client.getAssetByStorageKey(imageB.storageKey));

    client.uploadMetadataOverrides.clear();
    const second = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
    });

    assert.equal(second.ok, true);
    assert.deepEqual(second.counts, {
      plannedImages: 2,
      plannedTotal: 2,
      uploaded: 0,
      skipped: 2,
      failed: 0,
    });
    assert.equal(
      client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId).length,
      1,
    );
    assert.equal(
      client.callsOfType("upload").filter((call) => call.publicId === referenceB.publicId).length,
      1,
    );
    assert.equal(client.callsOfType("destroy").length, 0);
    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);
  });
});

test("post-upload lookup, download, and checksum failures are reported and reruns skip intact assets", async (t) => {
  await t.test("metadata lookup and checksum inspection failures", async () => {
    await withFixture(async (fixture) => {
      const client = new FakeCloudinaryClient();
      const [imageA, imageB] = fixture.images;
      const referenceA = referenceFor(imageA);
      const referenceB = referenceFor(imageB);
      client.failResourceWhenPresentPublicIds.add(referenceA.publicId);
      client.corruptDownloadPublicIds.add(referenceB.publicId);

      const first = await migrateStorageToCloudinary({
        db: fixture.db,
        sourceDir: fixture.sourceDir,
        config: CLOUDINARY_TEST_CONFIG,
        client,
      });

      assert.equal(first.ok, false);
      const failures = first.results.filter((result) => result.status === "failed");
      assert.deepEqual(
        failures.map((result) => result.storageKey).sort(),
        [imageA.storageKey, imageB.storageKey].sort(),
      );
      assert.ok(failures.every((result) => result.reason === "verification_failed"));
      assert.equal(first.counts.uploaded, 0);
      assert.equal(client.callsOfType("destroy").length, 0);
      assert.deepEqual(client.getAssetByStorageKey(imageA.storageKey).body, PNG_BYTES);
      assert.deepEqual(client.getAssetByStorageKey(imageB.storageKey).body, PNG_BYTES);

      client.failResourceWhenPresentPublicIds.clear();
      client.corruptDownloadPublicIds.clear();
      const second = await migrateStorageToCloudinary({
        db: fixture.db,
        sourceDir: fixture.sourceDir,
        config: CLOUDINARY_TEST_CONFIG,
        client,
      });

      assert.equal(second.ok, true);
      assert.deepEqual(second.counts, {
        plannedImages: 2,
        plannedTotal: 2,
        uploaded: 0,
        skipped: 2,
        failed: 0,
      });
      assert.equal(
        client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId).length,
        1,
      );
      assert.equal(
        client.callsOfType("upload").filter((call) => call.publicId === referenceB.publicId).length,
        1,
      );
      assert.equal(client.callsOfType("destroy").length, 0);
      await assertSourcesUnchanged(fixture);
      assertMetadataUnchanged(fixture);
    });
  });

  await t.test("download failure during verification", async () => {
    await withFixture(async (fixture) => {
      const client = new FakeCloudinaryClient();
      const [imageA, imageB] = fixture.images;
      const referenceA = referenceFor(imageA);
      client.failDownloadPublicIds.add(referenceA.publicId);

      const first = await migrateStorageToCloudinary({
        db: fixture.db,
        sourceDir: fixture.sourceDir,
        config: CLOUDINARY_TEST_CONFIG,
        client,
      });

      assert.equal(first.ok, false);
      const failure = first.results.find((result) => result.status === "failed");
      assert.equal(failure.storageKey, imageA.storageKey);
      assert.equal(failure.reason, "verification_failed");
      assert.equal(client.callsOfType("destroy").length, 0);
      assert.deepEqual(client.getAssetByStorageKey(imageA.storageKey).body, PNG_BYTES);
      assert.ok(client.getAssetByStorageKey(imageB.storageKey));

      client.failDownloadPublicIds.clear();
      const second = await migrateStorageToCloudinary({
        db: fixture.db,
        sourceDir: fixture.sourceDir,
        config: CLOUDINARY_TEST_CONFIG,
        client,
      });

      assert.equal(second.ok, true);
      assert.deepEqual(second.counts, {
        plannedImages: 2,
        plannedTotal: 2,
        uploaded: 0,
        skipped: 2,
        failed: 0,
      });
      assert.equal(
        client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId).length,
        1,
      );
      assert.equal(client.callsOfType("destroy").length, 0);
      await assertSourcesUnchanged(fixture);
      assertMetadataUnchanged(fixture);
    });
  });
});

test("remote lookup failures skip upload for that image and reruns recover", async () => {
  await withFixture(async (fixture) => {
    const client = new FakeCloudinaryClient();
    const [imageA, imageB] = fixture.images;
    const referenceA = referenceFor(imageA);
    client.failResourcePublicIds.add(referenceA.publicId);

    const first = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
    });

    assert.equal(first.ok, false);
    const failure = first.results.find((result) => result.status === "failed");
    assert.equal(failure.storageKey, imageA.storageKey);
    assert.equal(failure.reason, "remote_lookup_failed");
    assert.equal(
      client.callsOfType("upload").filter((call) => call.publicId === referenceA.publicId).length,
      0,
    );
    assert.ok(client.getAssetByStorageKey(imageB.storageKey));
    assert.equal(client.callsOfType("destroy").length, 0);

    client.failResourcePublicIds.clear();
    const second = await migrateStorageToCloudinary({
      db: fixture.db,
      sourceDir: fixture.sourceDir,
      config: CLOUDINARY_TEST_CONFIG,
      client,
    });

    assert.equal(second.ok, true);
    assert.deepEqual(second.counts, {
      plannedImages: 2,
      plannedTotal: 2,
      uploaded: 1,
      skipped: 1,
      failed: 0,
    });
    assert.equal(client.objects.size, 2);
    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);
  });
});

test("migration validates Cloudinary config after preflight without making requests or echoing secrets", async () => {
  await withFixture(async (fixture) => {
    const client = new FakeCloudinaryClient();
    const invalidSecret = "short-secret";

    await assert.rejects(
      migrateStorageToCloudinary({
        db: fixture.db,
        sourceDir: fixture.sourceDir,
        config: { ...CLOUDINARY_TEST_CONFIG, CLOUDINARY_API_SECRET: invalidSecret },
        client,
      }),
      (error) => {
        assert.match(error.message, /CLOUDINARY_API_SECRET:/);
        assert.ok(!error.message.includes(invalidSecret));
        assert.ok(!error.message.includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_KEY));
        return true;
      },
    );

    assert.equal(client.calls.length, 0);
    assert.equal(client.objects.size, 0);
    assertOnlyReadImageMetadata(fixture);
    await assertSourcesUnchanged(fixture);
    assertMetadataUnchanged(fixture);
  });
});

test("preflight rejects invalid, missing, mismatched, and unreferenced media before any Cloudinary request", async (t) => {
  async function expectPreflightFailure(mutate, pattern) {
    await withFixture(async (fixture) => {
      await mutate(fixture);
      // The intentional mutation is the baseline for this negative test: preflight
      // and the rejected migration must not change it any further.
      fixture.snapshot = metadataSnapshot(fixture);
      const sourceSnapshot = new Map();
      for (const [storageKey, source] of fixture.sourceFiles) {
        try {
          sourceSnapshot.set(storageKey, { stat: await stat(source.filePath) });
        } catch {
          sourceSnapshot.set(storageKey, null);
        }
      }

      const client = new FakeCloudinaryClient();
      const report = await migrateStorageToCloudinary({
        db: fixture.db,
        sourceDir: fixture.sourceDir,
        config: CLOUDINARY_TEST_CONFIG,
        client,
      });

      assert.equal(report.ok, false);
      assert.equal(report.phase, "preflight_failed");
      assert.equal(report.results.length, 0);
      assert.ok(
        report.errors.some((error) => pattern.test(error)),
        report.errors.join("\n"),
      );
      assert.equal(client.calls.length, 0);
      assert.equal(client.objects.size, 0);
      assertOnlyReadImageMetadata(fixture);
      assertMetadataUnchanged(fixture);

      for (const [storageKey, source] of fixture.sourceFiles) {
        const before = sourceSnapshot.get(storageKey);
        if (before === null) {
          await assert.rejects(stat(source.filePath), { code: "ENOENT" });
          continue;
        }
        const current = await stat(source.filePath);
        assert.equal(current.size, before.stat.size, `source size changed for ${storageKey}`);
        assert.equal(
          current.mtimeMs,
          before.stat.mtimeMs,
          `source mtime changed for ${storageKey}`,
        );
      }
    });
  }

  await t.test("missing local source file", async () => {
    await expectPreflightFailure(async (fixture) => {
      await rm(fixture.sourceFiles.get(fixture.images[0].storageKey).filePath);
    }, /source file is missing or unreadable/);
  });

  await t.test("size mismatch between source and metadata", async () => {
    await expectPreflightFailure(async (fixture) => {
      fixture.images[0].sizeBytes += 1;
    }, /does not match sizeBytes metadata/);
  });

  await t.test("missing sizeBytes metadata", async () => {
    await expectPreflightFailure(async (fixture) => {
      fixture.images[0].sizeBytes = 0;
    }, /invalid sizeBytes metadata/);
  });

  await t.test("MIME metadata mismatch", async () => {
    await expectPreflightFailure(async (fixture) => {
      fixture.images[0].mimeType = "image/jpeg";
    }, /mimeType does not match its extension/);
  });

  await t.test("missing MIME metadata", async () => {
    await expectPreflightFailure(async (fixture) => {
      delete fixture.images[0].mimeType;
    }, /mimeType does not match its extension/);
  });

  await t.test("broken product image reference", async () => {
    await expectPreflightFailure(async (fixture) => {
      fixture.products[0].imageIds = [];
    }, /is not referenced by product|coverImageId/);
  });

  await t.test("cover image from another product", async () => {
    await expectPreflightFailure(async (fixture) => {
      fixture.products[0].coverImageId = fixture.images[1]._id;
    }, /coverImageId references an image from another product/);
  });

  await t.test("unreferenced product image document", async () => {
    await expectPreflightFailure(async (fixture) => {
      const extraKey = newStorageKey("images", "png");
      const extraPath = await writeSource(fixture.sourceDir, extraKey, PNG_BYTES);
      const extraStat = await stat(extraPath);
      fixture.sourceFiles.set(extraKey, {
        filePath: extraPath,
        bytes: PNG_BYTES,
        mtimeMs: extraStat.mtimeMs,
      });
      fixture.images.push({
        _id: new ObjectId(),
        productId: fixture.products[0]._id,
        sellerId: fixture.products[0].sellerId,
        storageKey: extraKey,
        originalName: "extra.png",
        extension: "png",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES.length,
      });
    }, /is not referenced by product/);
  });

  await t.test("storage key outside the images prefix", async () => {
    await expectPreflightFailure(async (fixture) => {
      fixture.images[0].storageKey = newStorageKey("files", "png");
    }, /storageKey is not under the images\/ prefix/);
  });

  await t.test("duplicate storage key", async () => {
    await expectPreflightFailure(async (fixture) => {
      fixture.images[1].storageKey = fixture.images[0].storageKey;
    }, /duplicates storageKey/);
  });

  await t.test("invalid image content with matching size", async () => {
    await expectPreflightFailure(async (fixture) => {
      const sourcePath = fixture.sourceFiles.get(fixture.images[0].storageKey).filePath;
      await writeFile(sourcePath, Buffer.alloc(PNG_BYTES.length, 0x00));
    }, /failed content validation/);
  });
});
