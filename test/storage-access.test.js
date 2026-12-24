import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import { ObjectId } from "mongodb";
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
  purchaseProduct,
  uploadFile,
  uploadImage,
} from "./helpers.js";

const ctx = await createTestContext();
let admin;
let category;

function binaryParser(res, callback) {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

function getBinary(agent, url) {
  return agent.get(url).buffer(true).parse(binaryParser);
}

function assertNoStorageInternals(headers, label) {
  const serialized = JSON.stringify(headers);
  assert.ok(!serialized.includes("storageKey"), `${label} leaked storageKey`);
  assert.ok(!serialized.includes(".storage"), `${label} leaked a local storage path`);
  assert.ok(!serialized.includes("images/"), `${label} leaked an image storage key`);
  assert.ok(!serialized.includes("files/"), `${label} leaked a file storage key`);
}

before(async () => {
  admin = await createAdmin(ctx);
  category = await createCategory(admin.agent, {
    name: "Storage Security",
    slug: "storage-security",
    description: "Access-controlled preview images and private downloads.",
  });
});

after(async () => {
  await ctx.teardown();
});

test("media and download routes preserve visibility, entitlement, and header protections", async () => {
  const seller = await createApprovedSeller(ctx, admin.agent, {
    name: "Sora Seller",
    storeName: "Secure Storage Studio",
  });
  const rival = await createApprovedSeller(ctx, admin.agent, {
    name: "Ravi Rival",
    storeName: "Rival Storage Studio",
  });
  const buyer = await createBuyer(ctx, { name: "Bina Buyer" });
  const otherBuyer = await createBuyer(ctx, { name: "Omar Other" });

  const product = await createDraftProduct(seller.agent, {
    categoryId: category.id,
    title: "Storage Access Kit",
    priceMinor: 1900,
  });

  const uploadedImage = await uploadImage(seller.agent, product.id, {
    name: "private-preview.png",
  }).expect(201);
  await uploadFile(seller.agent, product.id, {
    name: "paid-guide.pdf",
  }).expect(201);

  const imageDoc = await ctx.collections
    .get("productImages")
    .findOne({ productId: new ObjectId(product.id) });
  const fileDoc = await ctx.collections
    .get("productFiles")
    .findOne({ productId: new ObjectId(product.id) });
  assert.ok(imageDoc && fileDoc);
  assert.match(imageDoc.storageKey, /^images\/[0-9a-f-]{36}\.png$/);
  assert.match(fileDoc.storageKey, /^files\/[0-9a-f-]{36}\.pdf$/);
  await access(path.join(ctx.uploadDir, imageDoc.storageKey));
  await access(path.join(ctx.uploadDir, fileDoc.storageKey));

  const imageId = uploadedImage.body.data.images[0].id;
  assert.equal(uploadedImage.body.data.images[0].url, `/api/v1/media/images/${imageId}`);
  const imageUrl = `/api/v1/media/images/${imageId}`;

  // Unapproved product images remain hidden from anonymous users and unrelated roles.
  const anonymousDraftImage = await freshAgent(ctx.app).get(imageUrl);
  assert.equal(anonymousDraftImage.status, 404);
  assert.equal(anonymousDraftImage.body.error.code, "IMAGE_NOT_FOUND");
  await buyer.agent.get(imageUrl).expect(403);
  await rival.agent.get(imageUrl).expect(403);

  for (const allowed of [seller.agent, admin.agent]) {
    const response = await getBinary(allowed, imageUrl);
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], "image/png");
    assert.equal(response.headers["content-length"], String(PNG_BYTES.length));
    assert.equal(response.headers["cache-control"], "private, no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.deepEqual(response.body, PNG_BYTES);
    assertNoStorageInternals(response.headers, "draft image response headers");
  }

  // Approval keeps the same route and bytes, now publicly readable and cacheable.
  await seller.agent.post(`/api/v1/products/${product.id}/submit`).expect(200);
  await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: product.revision, featured: false })
    .expect(200);

  const publicImage = await getBinary(freshAgent(ctx.app), imageUrl);
  assert.equal(publicImage.status, 200);
  assert.equal(publicImage.headers["content-type"], "image/png");
  assert.equal(publicImage.headers["cache-control"], "public, max-age=60");
  assert.equal(publicImage.headers["content-disposition"], "inline");
  assert.equal(publicImage.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(publicImage.body, PNG_BYTES);
  assertNoStorageInternals(publicImage.headers, "approved image response headers");

  const order = await purchaseProduct(ctx, buyer.agent, { productId: product.id });
  const downloadUrl = `/api/v1/buyer/downloads/${order.id}/${product.id}/${fileDoc._id}`;

  // Download authorization matrix: auth, role, and paid-order ownership/entitlement.
  await freshAgent(ctx.app).get(downloadUrl).expect(401);
  await seller.agent.get(downloadUrl).expect(403);
  await admin.agent.get(downloadUrl).expect(403);
  const foreignDownload = await otherBuyer.agent.get(downloadUrl);
  assert.equal(foreignDownload.status, 404);
  assert.equal(foreignDownload.body.error.code, "DOWNLOAD_NOT_AVAILABLE");

  const paidDownload = await getBinary(buyer.agent, downloadUrl);
  assert.equal(paidDownload.status, 200);
  assert.equal(paidDownload.headers["content-type"], "application/pdf");
  assert.equal(paidDownload.headers["content-length"], String(PDF_BYTES.length));
  assert.equal(paidDownload.headers["cache-control"], "private, no-store");
  assert.equal(paidDownload.headers["x-content-type-options"], "nosniff");
  assert.ok(
    paidDownload.headers["content-disposition"].startsWith('attachment; filename="paid-guide.pdf"'),
  );
  assert.deepEqual(paidDownload.body, PDF_BYTES);
  assertNoStorageInternals(paidDownload.headers, "paid download response headers");

  const events = await ctx.collections
    .get("downloadEvents")
    .countDocuments({ orderId: new ObjectId(order.id), fileId: fileDoc._id });
  assert.equal(events, 1);
});
