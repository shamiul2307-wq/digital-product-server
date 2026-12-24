import assert from "node:assert/strict";
import test from "node:test";
import { PDF_BYTES, PNG_BYTES } from "./helpers.js";
import {
  CLOUDINARY_TEST_CONFIG,
  FakeCloudinaryClient,
  cloudinaryNotFoundError,
} from "./fake-cloudinary.js";
import {
  DEFAULT_CLOUDINARY_ASSET_PREFIX,
  cloudinaryConfigValidationIssues,
  validateCloudinaryConfig,
} from "../src/lib/storage/cloudinary-config.js";
import {
  cloudinaryReferenceForStorageKey,
  createCloudinaryClient,
  createCloudinaryStorageAdapter,
} from "../src/lib/storage/cloudinary-storage.js";
import {
  StorageObjectNotFoundError,
  STORAGE_KEY_PATTERN,
} from "../src/lib/storage/storage-utils.js";

const IMAGE_KEY = "images/00000000-0000-4000-8000-000000000001.png";
const FILE_KEY = "files/00000000-0000-4000-8000-000000000002.pdf";

function createAdapter(overrides = {}) {
  const client = new FakeCloudinaryClient();
  const adapter = createCloudinaryStorageAdapter(
    { ...CLOUDINARY_TEST_CONFIG, ...overrides },
    { client },
  );
  return { client, adapter };
}

test("Cloudinary references deterministically map existing storage keys to private assets", () => {
  assert.deepEqual(cloudinaryReferenceForStorageKey(IMAGE_KEY), {
    storageKey: IMAGE_KEY,
    area: "images",
    resourceType: "image",
    type: "private",
    publicId: "pixelmart/images/00000000-0000-4000-8000-000000000001",
    format: "png",
    filename: "00000000-0000-4000-8000-000000000001.png",
  });

  assert.deepEqual(cloudinaryReferenceForStorageKey(FILE_KEY), {
    storageKey: FILE_KEY,
    area: "files",
    resourceType: "raw",
    type: "private",
    publicId: "pixelmart/files/00000000-0000-4000-8000-000000000002.pdf",
    format: "",
    filename: "00000000-0000-4000-8000-000000000002.pdf",
  });

  assert.deepEqual(
    cloudinaryReferenceForStorageKey(IMAGE_KEY, "custom/tenant"),
    cloudinaryReferenceForStorageKey(IMAGE_KEY, "custom/tenant"),
  );
  assert.equal(
    cloudinaryReferenceForStorageKey(IMAGE_KEY, "custom/tenant").publicId,
    "custom/tenant/images/00000000-0000-4000-8000-000000000001",
  );
  assert.equal(
    cloudinaryReferenceForStorageKey(FILE_KEY, "custom/tenant").publicId,
    "custom/tenant/files/00000000-0000-4000-8000-000000000002.pdf",
  );
  assert.equal(
    cloudinaryReferenceForStorageKey(IMAGE_KEY, "").publicId,
    `${DEFAULT_CLOUDINARY_ASSET_PREFIX}/images/00000000-0000-4000-8000-000000000001`,
  );

  for (const invalidKey of [
    "../secret.png",
    "other/00000000-0000-4000-8000-000000000000.png",
    "images/not-a-uuid.png",
    null,
  ]) {
    assert.throws(() => cloudinaryReferenceForStorageKey(invalidKey), /Invalid storage key/);
  }
});

test("Cloudinary readiness pings with sanitized health and readiness errors", async () => {
  const { client, adapter } = createAdapter();

  assert.equal(adapter.driver, "cloudinary");
  assert.deepEqual(await adapter.checkStorageHealth(), { ok: true, status: "ready" });
  assert.equal(client.callsOfType("ping").length, 1);

  client.failPing = true;
  assert.deepEqual(await adapter.checkStorageHealth(), {
    ok: false,
    status: "unavailable",
  });

  await assert.rejects(adapter.ensureStorageReady(), (error) => {
    assert.equal(error.message, "Cloudinary storage is not ready.");
    for (const secret of [
      CLOUDINARY_TEST_CONFIG.CLOUDINARY_CLOUD_NAME,
      CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_KEY,
      CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET,
    ]) {
      assert.ok(!error.message.includes(secret));
    }
    return true;
  });
});

test("Cloudinary adapter saves and reads private images and private raw files", async () => {
  const { client, adapter } = createAdapter();

  const imageKey = await adapter.saveStoredBuffer("images", "png", PNG_BYTES);
  const fileKey = await adapter.saveStoredBuffer("files", "pdf", PDF_BYTES);

  assert.match(imageKey, STORAGE_KEY_PATTERN);
  assert.match(imageKey, /^images\/[0-9a-f-]{36}\.png$/);
  assert.match(fileKey, STORAGE_KEY_PATTERN);
  assert.match(fileKey, /^files\/[0-9a-f-]{36}\.pdf$/);
  assert.ok(!JSON.stringify({ imageKey, fileKey }).includes("http"));

  const uploads = client.callsOfType("upload");
  assert.equal(uploads.length, 2);

  const imageUpload = uploads.find((call) => call.publicId.startsWith("pixelmart/images/"));
  const fileUpload = uploads.find((call) => call.publicId.startsWith("pixelmart/files/"));
  assert.ok(imageUpload);
  assert.ok(fileUpload);

  assert.equal(imageUpload.resourceType, "image");
  assert.equal(imageUpload.deliveryType, "private");
  assert.equal(imageUpload.publicId, `pixelmart/images/${imageKey.slice(7, -4)}`);
  assert.equal(imageUpload.format, "png");
  assert.equal(imageUpload.filename, `${imageKey.slice(7, -4)}.png`);
  assert.deepEqual(imageUpload.buffer, PNG_BYTES);

  assert.equal(fileUpload.resourceType, "raw");
  assert.equal(fileUpload.deliveryType, "private");
  assert.equal(fileUpload.publicId, `pixelmart/files/${fileKey.slice(6)}`);
  assert.equal(fileUpload.format, "");
  assert.equal(fileUpload.filename, fileKey.slice(6));
  assert.deepEqual(fileUpload.buffer, PDF_BYTES);

  assert.deepEqual(await adapter.readStoredBuffer(imageKey), PNG_BYTES);
  assert.deepEqual(await adapter.readStoredBuffer(fileKey), PDF_BYTES);

  const downloads = client.callsOfType("download");
  assert.equal(downloads.length, 2);
  assert.deepEqual(
    downloads.map((call) => ({
      resourceType: call.resourceType,
      deliveryType: call.deliveryType,
      publicId: call.publicId,
    })),
    [
      { resourceType: "image", deliveryType: "private", publicId: imageUpload.publicId },
      { resourceType: "raw", deliveryType: "private", publicId: fileUpload.publicId },
    ],
  );
});

test("Cloudinary adapter applies a custom asset prefix to both storage areas", async () => {
  const { client, adapter } = createAdapter({ CLOUDINARY_ASSET_PREFIX: "tenant/alpha" });

  const imageKey = await adapter.saveStoredBuffer("images", "png", PNG_BYTES);
  const fileKey = await adapter.saveStoredBuffer("files", "pdf", PDF_BYTES);

  const uploads = client.callsOfType("upload");
  assert.equal(
    uploads.find((call) => call.resourceType === "image").publicId,
    `tenant/alpha/images/${imageKey.slice(7, -4)}`,
  );
  assert.equal(
    uploads.find((call) => call.resourceType === "raw").publicId,
    `tenant/alpha/files/${fileKey.slice(6)}`,
  );
  assert.deepEqual(await adapter.readStoredBuffer(imageKey), PNG_BYTES);
  assert.deepEqual(await adapter.readStoredBuffer(fileKey), PDF_BYTES);
});

test("Cloudinary adapter surfaces generic upload failures so metadata is never created", async () => {
  const { client, adapter } = createAdapter();
  client.failAllUploads = true;

  await assert.rejects(adapter.saveStoredBuffer("images", "png", PNG_BYTES), (error) => {
    assert.equal(error.message, "Stored object could not be saved.");
    for (const secret of [
      CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_KEY,
      CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET,
    ]) {
      assert.ok(!error.message.includes(secret));
    }
    return true;
  });
  await assert.rejects(adapter.saveStoredBuffer("files", "pdf", PDF_BYTES), {
    message: "Stored object could not be saved.",
  });
  assert.equal(client.objects.size, 0);
  assert.equal(client.callsOfType("upload").length, 2);
});

test("Cloudinary adapter maps missing objects to not-found and keeps other read failures generic", async () => {
  const { client, adapter } = createAdapter();

  await assert.rejects(
    adapter.readStoredBuffer("images/00000000-0000-4000-8000-000000000000.png"),
    (error) => {
      assert.ok(error instanceof StorageObjectNotFoundError);
      assert.equal(error.code, "STORAGE_OBJECT_NOT_FOUND");
      return true;
    },
  );

  const fileKey = await adapter.saveStoredBuffer("files", "pdf", PDF_BYTES);
  const fileReference = cloudinaryReferenceForStorageKey(fileKey);
  client.failDownloadPublicIds.add(fileReference.publicId);

  await assert.rejects(adapter.readStoredBuffer(fileKey), (error) => {
    assert.ok(!(error instanceof StorageObjectNotFoundError));
    assert.equal(error.message, "Stored object could not be read.");
    assert.ok(!error.message.includes(fileReference.publicId));
    assert.ok(!error.message.includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_KEY));
    assert.ok(!error.message.includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET));
    return true;
  });

  const before = client.calls.length;
  for (const invalidKey of [
    "../secret.png",
    "other/00000000-0000-4000-8000-000000000000.png",
    "images/not-a-uuid.png",
    null,
  ]) {
    await assert.rejects(adapter.readStoredBuffer(invalidKey), /Invalid storage key/);
  }
  assert.equal(client.calls.length, before);
});

test("Cloudinary adapter deletes through the private asset mapping and treats invalid deletes as no-ops", async () => {
  const { client, adapter } = createAdapter();
  const imageKey = await adapter.saveStoredBuffer("images", "png", PNG_BYTES);
  const fileKey = await adapter.saveStoredBuffer("files", "pdf", PDF_BYTES);

  await adapter.deleteStoredBuffer(imageKey);
  assert.equal(client.getAssetByStorageKey(imageKey), null);
  const imageDestroy = client.callsOfType("destroy").find((call) => call.resourceType === "image");
  assert.ok(imageDestroy);
  assert.equal(imageDestroy.deliveryType, "private");
  assert.equal(imageDestroy.publicId, `pixelmart/images/${imageKey.slice(7, -4)}`);

  const before = client.calls.length;
  await adapter.deleteStoredBuffer("../outside.png");
  await adapter.deleteStoredBuffer(null);
  assert.equal(client.calls.length, before);

  client.failDestroyPublicIds.add(cloudinaryReferenceForStorageKey(fileKey).publicId);
  await adapter.deleteStoredBuffer(fileKey);
  const fileDestroy = client.callsOfType("destroy").at(-1);
  assert.equal(fileDestroy.resourceType, "raw");
  assert.equal(fileDestroy.deliveryType, "private");
  assert.equal(fileDestroy.publicId, cloudinaryReferenceForStorageKey(fileKey).publicId);
});

test("Cloudinary adapter rejects invalid configuration without echoing credentials", () => {
  const invalidCases = [
    [{ CLOUDINARY_CLOUD_NAME: undefined }, "CLOUDINARY_CLOUD_NAME"],
    [{ CLOUDINARY_CLOUD_NAME: "bad cloud name" }, "CLOUDINARY_CLOUD_NAME"],
    [{ CLOUDINARY_API_KEY: "short" }, "CLOUDINARY_API_KEY"],
    [{ CLOUDINARY_API_SECRET: "" }, "CLOUDINARY_API_SECRET"],
    [{ CLOUDINARY_API_SECRET: "too-short" }, "CLOUDINARY_API_SECRET"],
    [{ CLOUDINARY_ASSET_PREFIX: "PascalCase" }, "CLOUDINARY_ASSET_PREFIX"],
    [{ CLOUDINARY_ASSET_PREFIX: "a//b" }, "CLOUDINARY_ASSET_PREFIX"],
  ];

  for (const [override, field] of invalidCases) {
    assert.throws(
      () =>
        createCloudinaryStorageAdapter(
          { ...CLOUDINARY_TEST_CONFIG, ...override },
          { client: new FakeCloudinaryClient() },
        ),
      (error) => {
        assert.match(error.message, new RegExp(`${field}:`));
        assert.ok(!error.message.includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET));
        assert.ok(!error.message.includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_KEY));
        return true;
      },
    );
  }
});

test("Cloudinary config validation trims values, defaults the prefix, and reports only issues", () => {
  const parsed = validateCloudinaryConfig({
    CLOUDINARY_CLOUD_NAME: " pixelmart-prod ",
    CLOUDINARY_API_KEY: " 123456789012345 ",
    CLOUDINARY_API_SECRET: "  secret-value-0000000000000000  ",
    CLOUDINARY_ASSET_PREFIX: " ",
  });

  assert.deepEqual(parsed, {
    CLOUDINARY_CLOUD_NAME: "pixelmart-prod",
    CLOUDINARY_API_KEY: "123456789012345",
    CLOUDINARY_API_SECRET: "secret-value-0000000000000000",
    CLOUDINARY_ASSET_PREFIX: DEFAULT_CLOUDINARY_ASSET_PREFIX,
  });
  assert.ok(Object.isFrozen(parsed));

  const prefixed = validateCloudinaryConfig({
    ...CLOUDINARY_TEST_CONFIG,
    CLOUDINARY_ASSET_PREFIX: " custom/env ",
  });
  assert.equal(prefixed.CLOUDINARY_ASSET_PREFIX, "custom/env");

  const malformed = {
    CLOUDINARY_CLOUD_NAME: "bad cloud",
    CLOUDINARY_API_KEY: "bad key",
    CLOUDINARY_API_SECRET: "short",
    CLOUDINARY_ASSET_PREFIX: "Bad/Prefix",
  };
  const issues = cloudinaryConfigValidationIssues(malformed);
  assert.deepEqual(
    issues.map((issue) => issue.field),
    [
      "CLOUDINARY_CLOUD_NAME",
      "CLOUDINARY_API_KEY",
      "CLOUDINARY_API_SECRET",
      "CLOUDINARY_ASSET_PREFIX",
    ],
  );
  for (const issue of issues) {
    assert.ok(!issue.message.includes(malformed[issue.field]));
  }

  assert.throws(
    () =>
      validateCloudinaryConfig({
        ...CLOUDINARY_TEST_CONFIG,
        CLOUDINARY_API_SECRET: "short-secret",
      }),
    (error) => {
      assert.match(error.message, /CLOUDINARY_API_SECRET:/);
      assert.ok(!error.message.includes("short-secret"));
      return true;
    },
  );
});

test("real Cloudinary client wrapper passes explicit credentials and private options per call", async () => {
  const calls = {
    ping: [],
    resource: [],
    upload: [],
    destroy: [],
    privateDownloadUrl: [],
    fetch: [],
  };
  const sdk = {
    api: {
      async ping(options) {
        calls.ping.push(options);
        return { status: "ok" };
      },
      async resource(publicId, options) {
        calls.resource.push({ publicId, options });
        return {
          public_id: publicId,
          resource_type: options.resource_type,
          type: options.type,
          format: "png",
          bytes: 42,
          version: 7,
        };
      },
    },
    uploader: {
      async upload(file, options) {
        calls.upload.push({ file, options });
        return {
          public_id: options.public_id,
          resource_type: options.resource_type,
          type: options.type,
          format: options.format ?? "",
          bytes: Buffer.from(file).length,
          version: 9,
        };
      },
      async destroy(publicId, options) {
        calls.destroy.push({ publicId, options });
        return { result: "ok" };
      },
    },
    utils: {
      private_download_url(publicId, format, options) {
        calls.privateDownloadUrl.push({ publicId, format, options });
        return `https://signed.example/${encodeURIComponent(publicId)}?format=${format}`;
      },
    },
  };
  const fetchImpl = async (url) => {
    calls.fetch.push(url);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array(PNG_BYTES),
    };
  };

  const client = createCloudinaryClient(CLOUDINARY_TEST_CONFIG, { sdk, fetchImpl });
  const auth = {
    cloud_name: CLOUDINARY_TEST_CONFIG.CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET,
  };

  await client.ping();
  assert.deepEqual(calls.ping, [auth]);

  const imageReference = cloudinaryReferenceForStorageKey(IMAGE_KEY);
  const imageResource = await client.getResource(imageReference);
  assert.deepEqual(calls.resource[0], {
    publicId: imageReference.publicId,
    options: {
      ...auth,
      resource_type: "image",
      type: "private",
    },
  });
  assert.deepEqual(imageResource, {
    publicId: imageReference.publicId,
    resourceType: "image",
    type: "private",
    format: "png",
    bytes: 42,
    version: 7,
  });

  const uploadedImage = await client.upload({
    buffer: PNG_BYTES,
    resourceType: imageReference.resourceType,
    type: imageReference.type,
    publicId: imageReference.publicId,
    format: imageReference.format,
    filename: imageReference.filename,
  });
  assert.deepEqual(calls.upload[0].options, {
    ...auth,
    resource_type: "image",
    type: "private",
    public_id: imageReference.publicId,
    overwrite: false,
    unique_filename: false,
    use_filename: false,
    format: "png",
  });
  assert.equal(calls.upload[0].file, PNG_BYTES);
  assert.equal(uploadedImage.bytes, PNG_BYTES.length);

  const fileReference = cloudinaryReferenceForStorageKey(FILE_KEY);
  await client.upload({
    buffer: PDF_BYTES,
    resourceType: fileReference.resourceType,
    type: fileReference.type,
    publicId: fileReference.publicId,
    format: fileReference.format,
    filename: fileReference.filename,
  });
  assert.deepEqual(calls.upload[1].options, {
    ...auth,
    resource_type: "raw",
    type: "private",
    public_id: fileReference.publicId,
    overwrite: false,
    unique_filename: false,
    use_filename: false,
    filename: fileReference.filename,
  });

  const downloaded = await client.download({
    resourceType: imageReference.resourceType,
    type: imageReference.type,
    publicId: imageReference.publicId,
    format: imageReference.format,
  });
  assert.deepEqual(calls.privateDownloadUrl[0], {
    publicId: imageReference.publicId,
    format: "png",
    options: {
      ...auth,
      resource_type: "image",
      type: "private",
    },
  });
  assert.equal(
    calls.fetch[0],
    `https://signed.example/${encodeURIComponent(imageReference.publicId)}?format=png`,
  );
  assert.deepEqual(downloaded, PNG_BYTES);

  await client.destroy({
    resourceType: fileReference.resourceType,
    type: fileReference.type,
    publicId: fileReference.publicId,
  });
  assert.deepEqual(calls.destroy[0], {
    publicId: fileReference.publicId,
    options: {
      ...auth,
      resource_type: "raw",
      type: "private",
      invalidate: true,
    },
  });
});

test("real Cloudinary client wrapper maps 404 lookups, sanitizes download failures, and omits credentials from errors", async () => {
  const sdk = {
    api: {
      async resource(publicId) {
        if (publicId.endsWith("/missing")) {
          throw cloudinaryNotFoundError();
        }
        if (publicId.endsWith("/nested-missing")) {
          throw { error: { http_code: 404 } };
        }
        const error = new Error(`SDK failure for ${CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET}`);
        error.http_code = 500;
        throw error;
      },
    },
    uploader: {},
    utils: {
      private_download_url(publicId, format, options) {
        assert.equal(options.api_secret, CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET);
        return `https://signed.example/${encodeURIComponent(publicId)}/${format}`;
      },
    },
  };

  const rejectedFetch = async () => ({
    ok: false,
    status: 404,
    arrayBuffer: async () => new Uint8Array(),
  });
  const client = createCloudinaryClient(CLOUDINARY_TEST_CONFIG, {
    sdk,
    fetchImpl: rejectedFetch,
  });

  assert.equal(await client.getResource({ publicId: "pixelmart/images/missing" }), null);
  assert.equal(await client.getResource({ publicId: "pixelmart/images/nested-missing" }), null);
  await assert.rejects(client.getResource({ publicId: "pixelmart/images/error" }), (error) => {
    assert.equal(error.http_code, 500);
    return true;
  });

  await assert.rejects(
    client.download({
      resourceType: "image",
      type: "private",
      publicId: "pixelmart/images/missing",
      format: "png",
    }),
    (error) => {
      assert.equal(error.message, "Cloudinary private download was rejected.");
      assert.equal(error.http_code, 404);
      assert.ok(!error.message.includes("signed.example"));
      assert.ok(!error.message.includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET));
      return true;
    },
  );

  const failingClient = createCloudinaryClient(CLOUDINARY_TEST_CONFIG, {
    sdk,
    fetchImpl: async () => {
      throw new Error(`network failure ${CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET}`);
    },
  });
  await assert.rejects(
    failingClient.download({
      resourceType: "raw",
      type: "private",
      publicId: "pixelmart/files/example.pdf",
      format: "",
    }),
    (error) => {
      assert.equal(error.message, "Cloudinary private download request failed.");
      assert.ok(!error.message.includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_SECRET));
      return true;
    },
  );

  assert.throws(
    () =>
      createCloudinaryClient(
        { ...CLOUDINARY_TEST_CONFIG, CLOUDINARY_API_SECRET: "bad" },
        { sdk, fetchImpl: rejectedFetch },
      ),
    (error) => {
      assert.match(error.message, /CLOUDINARY_API_SECRET:/);
      assert.ok(!error.message.includes(CLOUDINARY_TEST_CONFIG.CLOUDINARY_API_KEY));
      return true;
    },
  );
});
