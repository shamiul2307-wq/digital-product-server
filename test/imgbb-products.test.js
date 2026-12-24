import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import { ObjectId } from "mongodb";
import {
  IMGBB_TEST_API_KEY,
  startFakeImgBbServer,
} from "./fake-imgbb.js";
import {
  PDF_BYTES,
  PNG_BYTES,
  createAdmin,
  createApprovedSeller,
  createBuyer,
  createCategory,
  createDraftProduct,
  createTestContext,
  freshAgent,
  uploadFile,
  uploadImage,
} from "./helpers.js";

const fakeImgBb = await startFakeImgBbServer();
const ctx = await createTestContext({
  env: {
    STORAGE_DRIVER: "imgbb",
    IMGBB_API_KEY: IMGBB_TEST_API_KEY,
    IMGBB_BASE_URL: fakeImgBb.baseUrl,
    IMGBB_TIMEOUT_MS: "1000",
  },
});

let admin;
let category;
let seller;
let rival;
let buyer;

before(async () => {
  admin = await createAdmin(ctx);
  category = await createCategory(admin.agent, {
    name: "ImgBB Hosting",
    slug: "imgbb-hosting",
    description: "Products whose preview images are hosted on ImgBB.",
  });
  seller = await createApprovedSeller(ctx, admin.agent, {
    name: "Ivy Imgbb",
    storeName: "Ivy Digital Studio",
  });
  rival = await createApprovedSeller(ctx, admin.agent, {
    name: "Rory Rival",
    storeName: "Rival Digital Studio",
  });
  buyer = await createBuyer(ctx, { name: "Bella Buyer" });
});

after(async () => {
  await ctx.teardown();
  await fakeImgBb.close();
});

function assertNoSecrets(value, label) {
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes(IMGBB_TEST_API_KEY), `${label} leaked the ImgBB API key`);
  assert.ok(!serialized.includes(fakeImgBb.baseUrl), `${label} leaked the ImgBB base URL`);
  for (const key of ["storageKey", "providerId", "imageIds", "fileIds"]) {
    assert.ok(!serialized.includes(`"${key}"`), `${label} leaked ${key}`);
  }
}

test("ImgBB mode uploads via the backend, stores direct URL metadata, and keeps private files local", async () => {
  const product = await createDraftProduct(seller.agent, {
    categoryId: category.id,
    title: "ImgBB Preview Kit",
    priceMinor: 2400,
  });

  const uploaded = await uploadImage(seller.agent, product.id, { name: "cover.png" }).expect(201);
  const imageDto = uploaded.body.data.images[0];
  assert.equal(imageDto.isCover, true);
  assert.equal(imageDto.url, "https://i.ibb.co/img1abc/image.png");
  assertNoSecrets(uploaded.body, "managed product after image upload");

  // ImgBB received a server-side multipart request carrying the secret key field.
  assert.equal(fakeImgBb.state.uploadCalls.length, 1);
  const uploadCall = fakeImgBb.state.uploadCalls[0];
  assert.equal(uploadCall.key, IMGBB_TEST_API_KEY);
  assert.equal(uploadCall.filename, "cover.png");
  assert.equal(uploadCall.name, "cover.png");
  assert.match(uploadCall.contentType, /^multipart\/form-data; boundary=/);

  // MongoDB stores the canonical direct URL + metadata; no image binary or local key.
  const imageDoc = await ctx.collections
    .get("productImages")
    .findOne({ productId: new ObjectId(product.id) });
  assert.ok(imageDoc);
  assert.equal(imageDoc.provider, "imgbb");
  assert.equal(imageDoc.url, "https://i.ibb.co/img1abc/image.png");
  assert.equal(imageDoc.providerId, "img1abc");
  assert.equal(imageDoc.width, 1);
  assert.equal(imageDoc.height, 1);
  assert.equal(imageDoc.storageKey, undefined);
  assert.equal(imageDoc.originalName, "cover.png");
  assert.equal(imageDoc.sizeBytes, PNG_BYTES.length);

  // No preview image file was written to local disk in ImgBB mode.
  assert.deepEqual(await readdir(path.join(ctx.uploadDir, "images")), []);

  // Private digital files stay on the existing local adapter (UPLOAD_DIR/files).
  const withFile = await uploadFile(seller.agent, product.id, { name: "guide.pdf" }).expect(201);
  const fileDoc = await ctx.collections
    .get("productFiles")
    .findOne({ productId: new ObjectId(product.id) });
  assert.ok(fileDoc);
  assert.match(fileDoc.storageKey, /^files\/[0-9a-f-]{36}\.pdf$/);
  assert.deepEqual(await readFile(path.join(ctx.uploadDir, fileDoc.storageKey)), PDF_BYTES);
  assert.equal(withFile.body.data.files.length, 1);
  assert.equal(JSON.stringify(withFile.body).includes(fileDoc.storageKey), false);

  // Draft image media route preserves visibility checks before redirecting.
  const imageUrl = `/api/v1/media/images/${imageDto.id}`;
  const anonymousDraft = await freshAgent(ctx.app).get(imageUrl);
  assert.equal(anonymousDraft.status, 404);
  await buyer.agent.get(imageUrl).expect(403);
  await rival.agent.get(imageUrl).expect(403);

  for (const allowed of [seller.agent, admin.agent]) {
    const response = await allowed.get(imageUrl);
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, "https://i.ibb.co/img1abc/image.png");
    assert.equal(response.headers["cache-control"], "private, no-store");
  }

  // Approval keeps the direct URL public and cacheable through the media route.
  await seller.agent.post(`/api/v1/products/${product.id}/submit`).expect(200);
  await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: product.revision, featured: false })
    .expect(200);

  const publicRedirect = await freshAgent(ctx.app).get(imageUrl);
  assert.equal(publicRedirect.status, 302);
  assert.equal(publicRedirect.headers.location, "https://i.ibb.co/img1abc/image.png");
  assert.equal(publicRedirect.headers["cache-control"], "public, max-age=60");

  const publicDetail = await freshAgent(ctx.app).get(`/api/v1/products/${product.slug}`).expect(200);
  assert.equal(publicDetail.body.data.images.length, 1);
  assert.equal(publicDetail.body.data.images[0].url, "https://i.ibb.co/img1abc/image.png");
  assert.equal(publicDetail.body.data.files[0].name, "guide.pdf");
  assertNoSecrets(publicDetail.body, "public product detail");

  // Seller dashboard cover image uses the same direct URL rule.
  const dashboard = await seller.agent.get("/api/v1/seller/dashboard").expect(200);
  const summary = dashboard.body.data.recentProducts.find((item) => item.id === product.id);
  assert.ok(summary);
  assert.equal(summary.coverImageUrl, "https://i.ibb.co/img1abc/image.png");
  assertNoSecrets(dashboard.body, "seller dashboard");
});

test("legacy local images and migration-shaped docs keep working alongside ImgBB images", async () => {
  const product = await createDraftProduct(seller.agent, {
    categoryId: category.id,
    title: "Mixed Storage Kit",
    priceMinor: 2600,
  });

  const uploaded = await uploadImage(seller.agent, product.id).expect(201);
  const imgbbImageId = uploaded.body.data.images[0].id;
  const imgbbUrl = uploaded.body.data.images[0].url;
  assert.match(imgbbUrl, /^https:\/\/i\.ibb\.co\//);

  // At least one private digital file is required before submission.
  const file = await uploadFile(seller.agent, product.id, { name: "guide.pdf" }).expect(201);
  const fileId = file.body.data.files[0].id;

  const productObjectId = new ObjectId(product.id);
  const sellerObjectId = new ObjectId(seller.user.id);

  // Legacy local-only image (no ImgBB metadata).
  const legacyId = new ObjectId();
  const legacyKey = `images/${randomUUID()}.png`;
  await mkdir(path.join(ctx.uploadDir, "images"), { recursive: true });
  await writeFile(path.join(ctx.uploadDir, legacyKey), PNG_BYTES);
  const legacyTime = new Date(Date.now() + 1000);
  await ctx.collections.get("productImages").insertOne({
    _id: legacyId,
    productId: productObjectId,
    sellerId: sellerObjectId,
    storageKey: legacyKey,
    originalName: "legacy.png",
    extension: "png",
    mimeType: "image/png",
    sizeBytes: PNG_BYTES.length,
    alt: "Legacy local preview",
    createdAt: legacyTime,
    updatedAt: legacyTime,
  });

  // Migration-shaped image: keeps storageKey for rollback and adds ImgBB metadata.
  const migratedId = new ObjectId();
  const migratedKey = `images/${randomUUID()}.png`;
  await writeFile(path.join(ctx.uploadDir, migratedKey), PNG_BYTES);
  const migratedTime = new Date(Date.now() + 2000);
  const migratedUrl = "https://i.ibb.co/migrated1/preview.png";
  await ctx.collections.get("productImages").insertOne({
    _id: migratedId,
    productId: productObjectId,
    sellerId: sellerObjectId,
    storageKey: migratedKey,
    provider: "imgbb",
    url: migratedUrl,
    providerId: "migrated1",
    width: 1,
    height: 1,
    originalName: "migrated.png",
    extension: "png",
    mimeType: "image/png",
    sizeBytes: PNG_BYTES.length,
    alt: "Migrated preview",
    createdAt: migratedTime,
    updatedAt: migratedTime,
  });
  await ctx.collections
    .get("products")
    .updateOne(
      { _id: productObjectId },
      { $push: { imageIds: { $each: [legacyId, migratedId] } } },
    );

  await seller.agent.post(`/api/v1/products/${product.id}/submit`).expect(200);
  await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: product.revision, featured: false })
    .expect(200);

  const detail = await freshAgent(ctx.app).get(`/api/v1/products/${product.slug}`).expect(200);
  const images = detail.body.data.images;
  assert.equal(images.length, 3);
  assert.equal(images.find((image) => image.id === imgbbImageId).url, imgbbUrl);
  assert.equal(
    images.find((image) => image.id === String(legacyId)).url,
    `/api/v1/media/images/${legacyId}`,
  );
  assert.equal(images.find((image) => image.id === String(migratedId)).url, migratedUrl);

  // Legacy image still streams from local storage via the media route.
  const legacyResponse = await freshAgent(ctx.app)
    .get(`/api/v1/media/images/${legacyId}`)
    .buffer(true)
    .parse((res, callback) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => callback(null, Buffer.concat(chunks)));
    });
  assert.equal(legacyResponse.status, 200);
  assert.equal(legacyResponse.headers["content-type"], "image/png");
  assert.equal(legacyResponse.headers["cache-control"], "public, max-age=60");
  assert.deepEqual(legacyResponse.body, PNG_BYTES);

  // Migration-shaped image redirects to ImgBB and keeps its local source file for rollback.
  const migratedResponse = await freshAgent(ctx.app).get(`/api/v1/media/images/${migratedId}`);
  assert.equal(migratedResponse.status, 302);
  assert.equal(migratedResponse.headers.location, migratedUrl);
  await access(path.join(ctx.uploadDir, migratedKey));
  await access(path.join(ctx.uploadDir, legacyKey));

  // Deleting an ImgBB-backed image does not touch private files or local sources.
  await seller.agent
    .delete(`/api/v1/products/manage/${product.id}/images/${imgbbImageId}`)
    .expect(200);
  assert.equal(
    await ctx.collections.get("productImages").countDocuments({ _id: new ObjectId(imgbbImageId) }),
    0,
  );
  const fileDoc = await ctx.collections.get("productFiles").findOne({ _id: new ObjectId(fileId) });
  assert.ok(fileDoc);
  assert.deepEqual(await readFile(path.join(ctx.uploadDir, fileDoc.storageKey)), PDF_BYTES);
  await access(path.join(ctx.uploadDir, migratedKey));
  await access(path.join(ctx.uploadDir, legacyKey));
});

test("ImgBB failures return safe API errors, do not persist metadata, and leave private files intact", async () => {
  const product = await createDraftProduct(seller.agent, {
    categoryId: category.id,
    title: "ImgBB Failure Handling Kit",
    priceMinor: 2800,
  });
  const initialCallCount = fakeImgBb.state.uploadCalls.length;

  // Invalid image content is rejected by existing validation before any ImgBB call.
  const invalid = await uploadImage(seller.agent, product.id, {
    name: "broken.png",
    bytes: Buffer.from("not an image"),
  });
  assert.equal(invalid.status, 422);
  assert.equal(fakeImgBb.state.uploadCalls.length, initialCallCount);

  // ImgBB HTTP failure maps to a safe 502 without persisting image metadata.
  fakeImgBb.state.failures.push(500);
  const failed = await uploadImage(seller.agent, product.id, { name: "cover.png" });
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error.code, "IMAGE_UPLOAD_FAILED");
  assert.equal(failed.body.error.message, "Image upload failed. Please try again.");
  assert.ok(!JSON.stringify(failed.body).includes(IMGBB_TEST_API_KEY));
  assert.ok(!JSON.stringify(failed.body).includes(fakeImgBb.baseUrl));
  assert.equal(
    await ctx.collections
      .get("productImages")
      .countDocuments({ productId: new ObjectId(product.id) }),
    0,
  );

  // ImgBB timeout maps to 504 without persisting metadata.
  fakeImgBb.state.failures.push("hang");
  const timedOut = await uploadImage(seller.agent, product.id, { name: "cover.png" });
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.body.error.code, "IMAGE_UPLOAD_TIMEOUT");
  assert.ok(!JSON.stringify(timedOut.body).includes(IMGBB_TEST_API_KEY));
  assert.equal(
    await ctx.collections
      .get("productImages")
      .countDocuments({ productId: new ObjectId(product.id) }),
    0,
  );

  // A later successful upload and local private file continue to work normally.
  const retried = await uploadImage(seller.agent, product.id, { name: "cover.png" }).expect(201);
  assert.match(retried.body.data.images[0].url, /^https:\/\/i\.ibb\.co\//);
  await uploadFile(seller.agent, product.id, { name: "guide.pdf" }).expect(201);
  const fileDoc = await ctx.collections
    .get("productFiles")
    .findOne({ productId: new ObjectId(product.id) });
  assert.ok(fileDoc);
  assert.deepEqual(await readFile(path.join(ctx.uploadDir, fileDoc.storageKey)), PDF_BYTES);
});
