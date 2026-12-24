import assert from "node:assert/strict";
import test from "node:test";
import {
  IMGBB_DEFAULT_BASE_URL,
  IMGBB_DEFAULT_TIMEOUT_MS,
  imgbbConfigValidationIssues,
  validateImgBbConfig,
} from "../src/lib/storage/imgbb-config.js";
import {
  ImgBbUploadError,
  createImgBbClient,
  createImgBbStorageAdapter,
  isValidImgBbDirectUrl,
} from "../src/lib/storage/imgbb-storage.js";
import { PNG_BYTES } from "./helpers.js";

const TEST_KEY = "test-secret-imgbb-key-1234567890";
const TEST_CONFIG = Object.freeze({
  IMGBB_API_KEY: TEST_KEY,
  IMGBB_BASE_URL: "https://api.imgbb.com",
  IMGBB_TIMEOUT_MS: 15_000,
});

function uploadResponse(overrides = {}) {
  return {
    success: true,
    status: 200,
    data: {
      id: "abc123",
      url: "https://i.ibb.co/abc123/product.png",
      width: 800,
      height: 600,
      image: { mime: "image/png" },
      ...overrides,
    },
  };
}

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("ImgBB config validation trims values, defaults the official origin, and never echoes the key", () => {
  const parsed = validateImgBbConfig({
    IMGBB_API_KEY: ` ${TEST_KEY} `,
    IMGBB_BASE_URL: " ",
    IMGBB_TIMEOUT_MS: "20000",
  });

  assert.deepEqual(parsed, {
    IMGBB_API_KEY: TEST_KEY,
    IMGBB_BASE_URL: IMGBB_DEFAULT_BASE_URL,
    IMGBB_TIMEOUT_MS: 20_000,
  });
  assert.equal(Object.isFrozen(parsed), true);

  const defaulted = validateImgBbConfig({ IMGBB_API_KEY: TEST_KEY });
  assert.equal(defaulted.IMGBB_BASE_URL, "https://api.imgbb.com");
  assert.equal(defaulted.IMGBB_TIMEOUT_MS, IMGBB_DEFAULT_TIMEOUT_MS);

  const missing = imgbbConfigValidationIssues({}, { required: true });
  assert.deepEqual(missing, [
    { field: "IMGBB_API_KEY", message: "is required when STORAGE_DRIVER=imgbb" },
  ]);
  assert.deepEqual(imgbbConfigValidationIssues({}, { required: false }), []);

  for (const key of ["short", "bad key with spaces", `${TEST_KEY}!`, "a".repeat(129)]) {
    const issues = imgbbConfigValidationIssues({ IMGBB_API_KEY: key });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].field, "IMGBB_API_KEY");
  }

  for (const baseUrl of [
    "ftp://api.imgbb.com",
    "https://user:pass@api.imgbb.com",
    "https://api.imgbb.com?x=1",
    "https://api.imgbb.com#frag",
    "not a url",
  ]) {
    const issues = imgbbConfigValidationIssues({
      IMGBB_API_KEY: TEST_KEY,
      IMGBB_BASE_URL: baseUrl,
    });
    assert.equal(issues.length, 1, `expected issue for ${baseUrl}`);
    assert.equal(issues[0].field, "IMGBB_BASE_URL");
    assert.ok(!issues[0].message.includes(TEST_KEY));
  }

  assert.throws(
    () => validateImgBbConfig({ IMGBB_API_KEY: "bad key!" }),
    (error) => {
      assert.match(error.message, /IMGBB_API_KEY:/);
      assert.ok(!error.message.includes("bad key!"));
      return true;
    },
  );
});

test("only canonical i.ibb.co direct image URLs are accepted", () => {
  assert.equal(isValidImgBbDirectUrl("https://i.ibb.co/abc123/product.png"), true);
  assert.equal(isValidImgBbDirectUrl("https://i.ibb.co/aB_1-x/photo-1.webp"), true);

  for (const value of [
    "",
    null,
    undefined,
    123,
    "http://i.ibb.co/abc123/product.png",
    "https://i.ibb.co/abc123", // viewer/missing filename
    "https://i.ibb.co/abc123/thumb/product.png",
    "https://i.ibb.co/abc123/product.png?x=1",
    "https://i.ibb.co/abc123/product.png#frag",
    "https://user:pass@i.ibb.co/abc123/product.png",
    "https://i.ibb.co.evil.example/abc123/product.png",
    "https://ibb.co/abc123",
    "https://res.cloudinary.com/demo/image/upload/a.png",
    `https://i.ibb.co/${"a".repeat(3000)}/x.png`,
  ]) {
    assert.equal(isValidImgBbDirectUrl(value), false, `expected rejection for ${String(value)}`);
  }
});

test("upload sends multipart key/image to /1/upload and returns canonical metadata", async () => {
  const calls = [];
  const client = createImgBbClient(TEST_CONFIG, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(uploadResponse());
    },
  });

  const result = await client.uploadImage({
    buffer: PNG_BYTES,
    extension: "png",
    mimeType: "image/png",
    originalName: "cover image.png",
  });

  assert.deepEqual(result, {
    provider: "imgbb",
    url: "https://i.ibb.co/abc123/product.png",
    providerId: "abc123",
    width: 800,
    height: 600,
    mimeType: "image/png",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.imgbb.com/1/upload");
  assert.equal(calls[0].init.method, "POST");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.ok(!String(calls[0].url).includes(TEST_KEY));

  const form = calls[0].init.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get("key"), TEST_KEY);
  assert.equal(form.get("name"), "cover image.png");
  const image = form.get("image");
  assert.ok(image instanceof Blob);
  assert.equal(image.type, "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG_BYTES);
});

test("upload rejects invalid images locally without calling ImgBB", async () => {
  let fetchCalled = false;
  const client = createImgBbClient(TEST_CONFIG, {
    fetchImpl: async () => {
      fetchCalled = true;
      return jsonResponse(uploadResponse());
    },
  });

  for (const input of [
    { buffer: Buffer.alloc(0), extension: "png", mimeType: "image/png", originalName: "a.png" },
    {
      buffer: Buffer.from("not really a png"),
      extension: "png",
      mimeType: "image/png",
      originalName: "a.png",
    },
    {
      buffer: PNG_BYTES,
      extension: "png",
      mimeType: "image/jpeg",
      originalName: "a.png",
    },
    {
      buffer: PNG_BYTES,
      extension: "gif",
      mimeType: "image/png",
      originalName: "a.gif",
    },
  ]) {
    await assert.rejects(client.uploadImage(input), (error) => {
      assert.ok(error instanceof ImgBbUploadError);
      assert.equal(error.code, "IMGBB_INVALID_IMAGE");
      assert.equal(error.retryable, false);
      return true;
    });
  }

  assert.equal(fetchCalled, false);
});

test("upload classifies timeouts, network errors, API errors, and invalid provider responses without leaking secrets", async () => {
  const cases = [
    {
      name: "timeout",
      fetchImpl: async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
      code: "IMGBB_TIMEOUT",
      retryable: true,
      status: null,
    },
    {
      name: "network",
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
      code: "IMGBB_NETWORK_ERROR",
      retryable: true,
      status: null,
    },
    {
      name: "server error",
      fetchImpl: async () => jsonResponse({ success: false }, { status: 503 }),
      code: "IMGBB_API_ERROR",
      retryable: true,
      status: 503,
    },
    {
      name: "rate limit",
      fetchImpl: async () => jsonResponse({ success: false }, { status: 429 }),
      code: "IMGBB_API_ERROR",
      retryable: true,
      status: 429,
    },
    {
      name: "client error",
      fetchImpl: async () => jsonResponse({ success: false }, { status: 400 }),
      code: "IMGBB_API_ERROR",
      retryable: false,
      status: 400,
    },
    {
      name: "unsuccessful body",
      fetchImpl: async () => jsonResponse({ success: false, data: { url: "https://i.ibb.co/x/y.png" } }),
      code: "IMGBB_API_ERROR",
      retryable: false,
      status: null,
    },
    {
      name: "non-thumbnail host rejected",
      fetchImpl: async () =>
        jsonResponse(uploadResponse({ url: "https://thumbnails.example/abc/product.png" })),
      code: "IMGBB_INVALID_RESPONSE",
      retryable: false,
      status: null,
    },
    {
      name: "thumbnail path rejected",
      fetchImpl: async () =>
        jsonResponse(uploadResponse({ url: "https://i.ibb.co/abc/thumb/product.png" })),
      code: "IMGBB_INVALID_RESPONSE",
      retryable: false,
      status: null,
    },
    {
      name: "missing id",
      fetchImpl: async () => jsonResponse(uploadResponse({ id: "" })),
      code: "IMGBB_INVALID_RESPONSE",
      retryable: false,
      status: null,
    },
    {
      name: "invalid dimensions",
      fetchImpl: async () => jsonResponse(uploadResponse({ width: 0, height: 10 })),
      code: "IMGBB_INVALID_RESPONSE",
      retryable: false,
      status: null,
    },
    {
      name: "non-json response",
      fetchImpl: async () => new Response("not json", { status: 200 }),
      code: "IMGBB_API_ERROR",
      retryable: false,
      status: null,
    },
  ];

  for (const testCase of cases) {
    const client = createImgBbClient(TEST_CONFIG, { fetchImpl: testCase.fetchImpl });
    await assert.rejects(
      client.uploadImage({
        buffer: PNG_BYTES,
        extension: "png",
        mimeType: "image/png",
        originalName: "cover.png",
      }),
      (error) => {
        assert.ok(error instanceof ImgBbUploadError, testCase.name);
        assert.equal(error.code, testCase.code, testCase.name);
        assert.equal(error.retryable, testCase.retryable, testCase.name);
        assert.equal(error.status, testCase.status, testCase.name);
        assert.ok(!error.message.includes(TEST_KEY), `${testCase.name} leaked the API key`);
        return true;
      },
    );
  }
});

test("downloadImage verifies the URL, content type, and safe size limit", async () => {
  const calls = [];
  const client = createImgBbClient(TEST_CONFIG, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(PNG_BYTES, {
        status: 200,
        headers: { "Content-Type": "image/png", "Content-Length": String(PNG_BYTES.length) },
      });
    },
  });

  const bytes = await client.downloadImage("https://i.ibb.co/abc123/product.png");
  assert.deepEqual(bytes, PNG_BYTES);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.redirect, "follow");

  await assert.rejects(client.downloadImage("https://evil.example/a/b.png"), (error) => {
    assert.equal(error.code, "IMGBB_INVALID_URL");
    return true;
  });

  const nonImage = createImgBbClient(TEST_CONFIG, {
    fetchImpl: async () =>
      new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  });
  await assert.rejects(nonImage.downloadImage("https://i.ibb.co/a/b.png"), (error) => {
    assert.equal(error.code, "IMGBB_VERIFY_FAILED");
    return true;
  });

  const missing = createImgBbClient(TEST_CONFIG, {
    fetchImpl: async () => new Response("not found", { status: 404 }),
  });
  await assert.rejects(missing.downloadImage("https://i.ibb.co/a/b.png"), (error) => {
    assert.equal(error.code, "IMGBB_VERIFY_FAILED");
    assert.equal(error.retryable, false);
    return true;
  });

  const tooLarge = createImgBbClient(TEST_CONFIG, {
    fetchImpl: async () =>
      new Response(PNG_BYTES, {
        status: 200,
        headers: { "Content-Type": "image/png", "Content-Length": String(6 * 1024 * 1024) },
      }),
  });
  await assert.rejects(tooLarge.downloadImage("https://i.ibb.co/a/b.png"), (error) => {
    assert.equal(error.code, "IMGBB_VERIFY_FAILED");
    return true;
  });
});

test("ImgBB storage adapter exposes driver, readiness, save, and verify through the client", async () => {
  const calls = [];
  const client = {
    async uploadImage(input) {
      calls.push(["upload", input.extension]);
      return {
        provider: "imgbb",
        url: "https://i.ibb.co/abc123/product.png",
        providerId: "abc123",
        width: 10,
        height: 20,
        mimeType: "image/png",
      };
    },
    async downloadImage(url) {
      calls.push(["download", url]);
      return PNG_BYTES;
    },
  };

  const adapter = createImgBbStorageAdapter(TEST_CONFIG, { client });
  assert.equal(adapter.driver, "imgbb");
  assert.deepEqual(await adapter.checkStorageHealth(), { ok: true, status: "ready" });

  const saved = await adapter.saveImage({
    extension: "png",
    buffer: PNG_BYTES,
    mimeType: "image/png",
    originalName: "cover.png",
  });
  assert.equal(saved.url, "https://i.ibb.co/abc123/product.png");
  assert.deepEqual(await adapter.verifyImage(saved.url), PNG_BYTES);
  assert.deepEqual(calls, [
    ["upload", "png"],
    ["download", "https://i.ibb.co/abc123/product.png"],
  ]);

  const failingAdapter = createImgBbStorageAdapter(TEST_CONFIG, {
    client: {
      async uploadImage() {
        throw new Error(`raw SDK failure containing ${TEST_KEY}`);
      },
      async downloadImage() {
        throw new Error("unused");
      },
    },
  });
  await assert.rejects(
    failingAdapter.saveImage({
      extension: "png",
      buffer: PNG_BYTES,
      mimeType: "image/png",
      originalName: "cover.png",
    }),
    (error) => {
      assert.ok(error instanceof ImgBbUploadError);
      assert.equal(error.code, "IMGBB_UPLOAD_FAILED");
      assert.ok(!error.message.includes(TEST_KEY));
      return true;
    },
  );

  assert.throws(
    () => createImgBbStorageAdapter({ IMGBB_API_KEY: "" }),
    (error) => {
      assert.match(error.message, /IMGBB_API_KEY:/);
      return true;
    },
  );
});
