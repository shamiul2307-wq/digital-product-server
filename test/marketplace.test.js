import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ObjectId } from "mongodb";
import {
  PDF_BYTES,
  PNG_BYTES,
  createAdmin,
  createApprovedProduct,
  createApprovedSeller,
  createBuyer,
  createCategory,
  createDraftProduct,
  createPendingSeller,
  createTestContext,
  freshAgent,
  payExistingOrder,
  uploadFile,
  uploadImage,
} from "./helpers.js";

const ctx = await createTestContext();
let admin;
let uiCategory;
let audioCategory;
let fontCategory;

const LONG_SUMMARY = "A carefully crafted digital product for modern makers.";
const LONG_DESCRIPTION =
  "A complete digital product with source files and a practical guide for getting started.";

function assertNoPrivateKeys(value, label = "response") {
  const text = JSON.stringify(value);
  for (const key of ["storageKey", "fileIds", "imageIds"]) {
    assert.ok(!text.includes(`"${key}"`), `${label} leaked ${key}`);
  }
  assert.ok(!text.includes(".storage"), `${label} leaked a storage path`);
}

function binaryParser(res, callback) {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

function getBinary(agent, path) {
  return agent.get(path).buffer(true).parse(binaryParser);
}

before(async () => {
  admin = await createAdmin(ctx);
  uiCategory = await createCategory(admin.agent, {
    name: "UI Kits",
    slug: "ui-kits",
    description: "Dashboards, components, and design systems.",
  });
  audioCategory = await createCategory(admin.agent, {
    name: "Audio",
    slug: "audio",
    description: "Sample packs and sound design.",
  });
  fontCategory = await createCategory(admin.agent, {
    name: "Fonts",
    slug: "fonts",
    description: "Typefaces and lettering.",
  });
});

after(async () => {
  await ctx.teardown();
});

test("product CRUD enforces seller ownership, role checks, and the admin approval workflow", async () => {
  const seller = await createApprovedSeller(ctx, admin.agent, {
    name: "Nina Nova",
    storeName: "Nova Kits",
    description: "Analytics dashboard kits.",
  });
  const rival = await createApprovedSeller(ctx, admin.agent, {
    name: "Omar Orbit",
    storeName: "Orbit Goods",
    description: "Unrelated goods.",
  });
  const buyer = await createBuyer(ctx, { name: "Bea Browser" });
  const pending = await createPendingSeller(ctx, {
    name: "Perry Pending",
    storeName: "Pending Place",
  });

  // Role enforcement on creation; client cannot pick another seller.
  const forgedCreate = await seller.agent.post("/api/v1/products").send({
    categoryId: uiCategory.id,
    title: "Forged Product",
    summary: LONG_SUMMARY,
    description: LONG_DESCRIPTION,
    priceMinor: 1000,
    licenseType: "personal",
    sellerId: rival.user.id,
    status: "approved",
  });
  assert.equal(forgedCreate.status, 422);

  await freshAgent(ctx.app)
    .post("/api/v1/products")
    .send({
      categoryId: uiCategory.id,
      title: "Anon Product",
      summary: LONG_SUMMARY,
      description: LONG_DESCRIPTION,
      priceMinor: 1000,
      licenseType: "personal",
    })
    .expect(401);
  await buyer.agent
    .post("/api/v1/products")
    .send({
      categoryId: uiCategory.id,
      title: "Buyer Product",
      summary: LONG_SUMMARY,
      description: LONG_DESCRIPTION,
      priceMinor: 1000,
      licenseType: "personal",
    })
    .expect(403);
  await pending.agent
    .post("/api/v1/products")
    .send({
      categoryId: uiCategory.id,
      title: "Pending Product",
      summary: LONG_SUMMARY,
      description: LONG_DESCRIPTION,
      priceMinor: 1000,
      licenseType: "personal",
    })
    .expect(403);
  await admin.agent
    .post("/api/v1/products")
    .send({
      categoryId: uiCategory.id,
      title: "Admin Product",
      summary: LONG_SUMMARY,
      description: LONG_DESCRIPTION,
      priceMinor: 1000,
      licenseType: "personal",
    })
    .expect(403);

  await seller.agent
    .post("/api/v1/products")
    .send({
      title: "Missing Category",
      summary: LONG_SUMMARY,
      description: LONG_DESCRIPTION,
      priceMinor: 1000,
      licenseType: "personal",
    })
    .expect(422);
  await seller.agent
    .post("/api/v1/products")
    .send({
      categoryId: new ObjectId().toHexString(),
      title: "Ghost Category",
      summary: LONG_SUMMARY,
      description: LONG_DESCRIPTION,
      priceMinor: 1000,
      licenseType: "personal",
    })
    .expect(422)
    .expect((response) => assert.equal(response.body.error.code, "CATEGORY_NOT_FOUND"));

  const created = await seller.agent
    .post("/api/v1/products")
    .send({
      categoryId: uiCategory.id,
      title: "Nebula Dashboard Kit",
      summary: LONG_SUMMARY,
      description: LONG_DESCRIPTION,
      tags: ["Dashboard", "ui", "Dashboard"],
      priceMinor: 4900,
      licenseType: "commercial",
    })
    .expect(201);

  const product = created.body.data;
  assert.equal(product.status, "draft");
  assert.equal(product.slug, "nebula-dashboard-kit");
  assert.equal(product.revision, 1);
  assert.equal(product.sellerId, seller.user.id);
  assert.deepEqual(product.tags, ["dashboard", "ui"]);
  assert.deepEqual(product.images, []);
  assert.deepEqual(product.files, []);
  assert.equal(product.moderationReason, null);
  assertNoPrivateKeys(product, "create product");

  // Slug conflicts are rejected.
  const duplicateSlug = await seller.agent.post("/api/v1/products").send({
    categoryId: uiCategory.id,
    title: "Another Kit",
    slug: "nebula-dashboard-kit",
    summary: LONG_SUMMARY,
    description: LONG_DESCRIPTION,
    priceMinor: 1000,
    licenseType: "personal",
  });
  assert.equal(duplicateSlug.status, 409);
  assert.equal(duplicateSlug.body.error.code, "SLUG_CONFLICT");

  // Ownership isolation: the other seller cannot read or mutate anything.
  const rivalList = await rival.agent.get("/api/v1/products/manage").expect(200);
  assert.ok(!rivalList.body.data.some((item) => item.id === product.id));

  for (const response of [
    await rival.agent.get(`/api/v1/products/manage/${product.id}`),
    await rival.agent.patch(`/api/v1/products/${product.id}`).send({ priceMinor: 100 }),
    await rival.agent.delete(`/api/v1/products/${product.id}`),
    await rival.agent.post(`/api/v1/products/${product.id}/archive`),
    await rival.agent.post(`/api/v1/products/${product.id}/submit`),
    await uploadImage(rival.agent, product.id),
    await uploadFile(rival.agent, product.id),
    await rival.agent.delete(
      `/api/v1/products/manage/${product.id}/images/${new ObjectId().toHexString()}`,
    ),
    await rival.agent.delete(
      `/api/v1/products/manage/${product.id}/files/${new ObjectId().toHexString()}`,
    ),
  ]) {
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(response.body.error.code, "FORBIDDEN");
  }

  // Other roles cannot use management endpoints either.
  await buyer.agent.get(`/api/v1/products/manage/${product.id}`).expect(403);
  await buyer.agent.get("/api/v1/products/manage").expect(403);
  await pending.agent.get(`/api/v1/products/manage/${product.id}`).expect(403);
  await freshAgent(ctx.app).get("/api/v1/products/manage").expect(401);
  await freshAgent(ctx.app).get(`/api/v1/products/manage/${product.id}`).expect(401);

  // Admin can inspect any product, including drafts.
  const adminView = await admin.agent.get(`/api/v1/products/manage/${product.id}`).expect(200);
  assert.equal(adminView.body.data.status, "draft");
  assertNoPrivateKeys(adminView.body, "admin managed product");

  // Seller edits draft content and pricing.
  const edited = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ title: "Nebula Analytics Dashboard Kit", priceMinor: 5200 })
    .expect(200);
  assert.equal(edited.body.data.title, "Nebula Analytics Dashboard Kit");
  assert.equal(edited.body.data.priceMinor, 5200);
  assert.equal(edited.body.data.revision, 1);

  // A draft without media cannot be submitted.
  const incomplete = await seller.agent.post(`/api/v1/products/${product.id}/submit`);
  assert.equal(incomplete.status, 409);
  assert.equal(incomplete.body.error.code, "PRODUCT_INCOMPLETE");
  assert.deepEqual(incomplete.body.error.details, [{ missing: ["images", "files"] }]);

  // Upload one preview image and one private PDF.
  const withImage = await uploadImage(seller.agent, product.id).expect(201);
  assert.equal(withImage.body.data.images.length, 1);
  assert.equal(withImage.body.data.images[0].isCover, true);
  assert.equal(withImage.body.data.images[0].alt, "");
  assert.equal(withImage.body.data.revision, 1);
  const withFile = await uploadFile(seller.agent, product.id, {
    name: "nebula-dashboard.pdf",
  }).expect(201);
  assert.equal(withFile.body.data.files.length, 1);
  assert.equal(withFile.body.data.files[0].name, "nebula-dashboard.pdf");
  assert.equal(withFile.body.data.files[0].extension, "pdf");
  assert.equal(withFile.body.data.files[0].mimeType, "application/pdf");
  assert.equal(withFile.body.data.files[0].sizeBytes, PDF_BYTES.length);
  assert.equal(withFile.body.data.revision, 1);
  assertNoPrivateKeys(withFile.body, "managed product with media");

  // Submit for review.
  const submitted = await seller.agent.post(`/api/v1/products/${product.id}/submit`).expect(200);
  assert.equal(submitted.body.data.status, "pending_review");
  assert.ok(submitted.body.data.submittedAt);
  assert.equal(submitted.body.data.revision, 1);

  // Not publicly visible while pending review.
  await buyer.agent.get("/api/v1/products/nebula-dashboard-kit").expect(404);
  const pendingList = await buyer.agent.get("/api/v1/products?q=Nebula").expect(200);
  assert.equal(pendingList.body.data.length, 0);

  // Sellers cannot review their own products.
  const selfReview = await seller.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: 1 });
  assert.equal(selfReview.status, 403);
  const rivalReview = await rival.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: 1 });
  assert.equal(rivalReview.status, 403);

  // Admin review requires the matching revision.
  const stale = await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: 99 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "PRODUCT_REVISION_CONFLICT");

  // A media change while in review bumps the revision, invalidating stale decisions.
  const secondImage = await uploadImage(seller.agent, product.id, {
    name: "nebula-screen.png",
  }).expect(201);
  assert.equal(secondImage.body.data.revision, 2);
  assert.equal(secondImage.body.data.status, "pending_review");
  const staleAfterEdit = await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: 1 });
  assert.equal(staleAfterEdit.status, 409);
  assert.equal(staleAfterEdit.body.error.code, "PRODUCT_REVISION_CONFLICT");

  // Rejection requires a reason and surfaces it to the seller.
  const rejectNoReason = await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "reject", revision: 2 });
  assert.equal(rejectNoReason.status, 422);
  const rejected = await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "reject", revision: 2, reason: "Cover image is too small to read." })
    .expect(200);
  assert.equal(rejected.body.data.status, "rejected");
  assert.equal(rejected.body.data.moderationReason, "Cover image is too small to read.");
  const sellerSeesRejection = await seller.agent
    .get(`/api/v1/products/manage/${product.id}`)
    .expect(200);
  assert.equal(sellerSeesRejection.body.data.status, "rejected");
  assert.equal(sellerSeesRejection.body.data.moderationReason, "Cover image is too small to read.");
  // Rejected products are still not public.
  await buyer.agent.get("/api/v1/products/nebula-dashboard-kit").expect(404);

  // Seller resubmits; rejection reason clears on submission and admin approves.
  const resubmitted = await seller.agent.post(`/api/v1/products/${product.id}/submit`).expect(200);
  assert.equal(resubmitted.body.data.status, "pending_review");
  assert.equal(resubmitted.body.data.moderationReason, null);
  const approved = await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: 2, featured: true })
    .expect(200);
  assert.equal(approved.body.data.status, "approved");
  assert.equal(approved.body.data.featured, true);
  assert.ok(approved.body.data.reviewedAt);

  // Public detail now exposes complete information and both images.
  const publicDetail = await buyer.agent.get("/api/v1/products/nebula-dashboard-kit").expect(200);
  const dto = publicDetail.body.data;
  assert.equal(dto.title, "Nebula Analytics Dashboard Kit");
  assert.equal(dto.priceMinor, 5200);
  assert.equal(dto.currency, "USD");
  assert.equal(dto.licenseType, "commercial");
  assert.equal(dto.featured, true);
  assert.equal(dto.seller.storeName, "Nova Kits");
  assert.equal(dto.category.slug, "ui-kits");
  assert.equal(dto.images.length, 2);
  assert.equal(dto.images[0].isCover, true);
  assert.equal(dto.images[1].isCover, false);
  assert.equal(dto.images[0].url, `/api/v1/media/images/${dto.images[0].id}`);
  assert.deepEqual(Object.keys(dto.files[0]).sort(), [
    "extension",
    "mimeType",
    "name",
    "sizeBytes",
  ]);
  assertNoPrivateKeys(publicDetail.body, "public product detail");
  assert.equal("status" in dto, false);
  assert.equal("revision" in dto, false);
  assert.equal("moderationReason" in dto, false);

  // Editing an approved product sends it back for review and delists it.
  const reEdit = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ title: "Nebula Analytics Dashboard Kit v2" })
    .expect(200);
  assert.equal(reEdit.body.data.status, "pending_review");
  assert.equal(reEdit.body.data.featured, false);
  assert.equal(reEdit.body.data.revision, 3);
  await buyer.agent.get("/api/v1/products/nebula-dashboard-kit").expect(404);

  // Seller cannot self-approve via featured or review endpoints.
  await seller.agent
    .patch(`/api/v1/products/${product.id}/featured`)
    .send({ featured: true })
    .expect(403);
  const featuredWhilePending = await admin.agent
    .patch(`/api/v1/products/${product.id}/featured`)
    .send({ featured: true });
  assert.equal(featuredWhilePending.status, 409);

  await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: 3 })
    .expect(200);

  // Admin can feature/unfeature approved products.
  const featured = await admin.agent
    .patch(`/api/v1/products/${product.id}/featured`)
    .send({ featured: true })
    .expect(200);
  assert.equal(featured.body.data.featured, true);
  const sellerFeatured = await seller.agent
    .patch(`/api/v1/products/${product.id}/featured`)
    .send({ featured: false });
  assert.equal(sellerFeatured.status, 403);

  // Archiving is owner-scoped and removes the product from public views.
  await rival.agent.post(`/api/v1/products/${product.id}/archive`).expect(403);
  const archived = await seller.agent.post(`/api/v1/products/${product.id}/archive`).expect(200);
  assert.equal(archived.body.data.status, "archived");
  assert.equal(archived.body.data.featured, false);
  await buyer.agent.get("/api/v1/products/nebula-dashboard-kit").expect(404);
  const archivedEdit = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ priceMinor: 100 });
  assert.equal(archivedEdit.status, 409);
  assert.equal(archivedEdit.body.error.code, "PRODUCT_ARCHIVED");
  const archivedUpload = await uploadImage(seller.agent, product.id);
  assert.equal(archivedUpload.status, 409);
  const archivedDelete = await seller.agent.delete(`/api/v1/products/${product.id}`);
  assert.equal(archivedDelete.status, 409);

  // Admin sees every seller's products through /manage with sellerId filter.
  const all = await admin.agent
    .get(`/api/v1/products/manage?sellerId=${seller.user.id}&limit=50`)
    .expect(200);
  assert.ok(all.body.data.some((item) => item.id === product.id && item.status === "archived"));
  // Sellers cannot widen the filter to another seller.
  const forced = await seller.agent
    .get(`/api/v1/products/manage?sellerId=${rival.user.id}`)
    .expect(200);
  assert.ok(forced.body.data.every((item) => item.sellerId === seller.user.id));

  // Draft product deletion removes media rows and stored files.
  const draft = await createDraftProduct(seller.agent, {
    categoryId: uiCategory.id,
    title: "Disposable Draft",
    priceMinor: 900,
  });
  const draftImage = await uploadImage(seller.agent, draft.id).expect(201);
  await uploadFile(seller.agent, draft.id).expect(201);
  const draftImageId = draftImage.body.data.images[0].id;
  const deleted = await rival.agent.delete(`/api/v1/products/${draft.id}`);
  assert.equal(deleted.status, 403);
  const removed = await seller.agent.delete(`/api/v1/products/${draft.id}`).expect(200);
  assert.deepEqual(removed.body.data, { id: draft.id, deleted: true });
  await admin.agent.get(`/api/v1/products/manage/${draft.id}`).expect(404);
  await freshAgent(ctx.app).get(`/api/v1/media/images/${draftImageId}`).expect(404);
  const remainingImages = await ctx.collections
    .get("productImages")
    .countDocuments({ productId: new ObjectId(draft.id) });
  const remainingFiles = await ctx.collections
    .get("productFiles")
    .countDocuments({ productId: new ObjectId(draft.id) });
  assert.equal(remainingImages, 0);
  assert.equal(remainingFiles, 0);
});

test("uploads validate file names, types, magic bytes, and size limits, and private media stays access-controlled", async () => {
  const seller = await createApprovedSeller(ctx, admin.agent, {
    name: "Mia Media",
    storeName: "Media Forge",
  });
  const rival = await createApprovedSeller(ctx, admin.agent, {
    name: "Rex Rival",
    storeName: "Rival Media",
  });
  const product = await createDraftProduct(seller.agent, {
    categoryId: uiCategory.id,
    title: "Media Test Kit",
    priceMinor: 1500,
  });
  const productId = product.id;

  // First image becomes cover and is served to its owner and admins only while unapproved.
  const firstImage = await uploadImage(seller.agent, productId, {
    name: "Hero Cover.png",
  }).expect(201);
  const imageId = firstImage.body.data.images[0].id;
  const imageUrl = `/api/v1/media/images/${imageId}`;
  assert.equal(firstImage.body.data.images[0].url, imageUrl);

  const anonDraft = await freshAgent(ctx.app).get(imageUrl);
  assert.equal(anonDraft.status, 404);
  assert.equal(anonDraft.body.error.code, "IMAGE_NOT_FOUND");
  const buyer = await createBuyer(ctx, { name: "Uma Unapproved" });
  await buyer.agent.get(imageUrl).expect(403);
  await rival.agent.get(imageUrl).expect(403);

  const ownerBytes = await getBinary(seller.agent, imageUrl);
  assert.equal(ownerBytes.status, 200);
  assert.equal(ownerBytes.headers["content-type"], "image/png");
  assert.ok(ownerBytes.headers["cache-control"].includes("private"));
  assert.ok(Buffer.compare(ownerBytes.body, PNG_BYTES) === 0);
  const adminBytes = await getBinary(admin.agent, imageUrl);
  assert.equal(adminBytes.status, 200);
  assert.ok(Buffer.compare(adminBytes.body, PNG_BYTES) === 0);
  await freshAgent(ctx.app).get("/api/v1/media/images/not-an-id").expect(422);
  await freshAgent(ctx.app).get(`/api/v1/media/images/${new ObjectId().toHexString()}`).expect(404);

  // Filename and content validation.
  const missingName = await seller.agent
    .post(`/api/v1/products/manage/${productId}/images`)
    .set("Content-Type", "image/png")
    .send(PNG_BYTES);
  assert.equal(missingName.status, 422);
  assert.equal(missingName.body.error.code, "INVALID_FILE_NAME");

  const traversal = await uploadImage(seller.agent, productId, { name: "../evil.png" });
  assert.equal(traversal.status, 422);
  assert.equal(traversal.body.error.code, "INVALID_FILE_NAME");
  const hiddenFile = await uploadImage(seller.agent, productId, { name: ".png" });
  assert.equal(hiddenFile.status, 422);
  const noExtension = await uploadImage(seller.agent, productId, { name: "cover" });
  assert.equal(noExtension.status, 422);

  const gifImage = await uploadImage(seller.agent, productId, { name: "anim.gif" });
  assert.equal(gifImage.status, 422);
  assert.equal(gifImage.body.error.code, "IMAGE_TYPE_NOT_ALLOWED");
  const fakeJpg = await uploadImage(seller.agent, productId, { name: "cover.jpg" });
  assert.equal(fakeJpg.status, 422);
  assert.equal(fakeJpg.body.error.code, "IMAGE_CONTENT_MISMATCH");
  const emptyImage = await uploadImage(seller.agent, productId, { bytes: Buffer.alloc(0) });
  assert.equal(emptyImage.status, 422);
  assert.equal(emptyImage.body.error.code, "FILE_EMPTY");

  const tooBigImage = await uploadImage(seller.agent, productId, {
    name: "huge.png",
    bytes: Buffer.alloc(5 * 1024 * 1024 + 1, 0),
  });
  assert.equal(tooBigImage.status, 413);
  assert.equal(tooBigImage.body.error.code, "IMAGE_TOO_LARGE");

  const jsonUpload = await seller.agent
    .post(`/api/v1/products/manage/${productId}/images`)
    .set("X-File-Name", "cover.png")
    .send({ not: "binary" });
  assert.equal(jsonUpload.status, 415);
  assert.equal(jsonUpload.body.error.code, "UNSUPPORTED_MEDIA_TYPE");

  const disallowedFile = await uploadFile(seller.agent, productId, { name: "payload.exe" });
  assert.equal(disallowedFile.status, 422);
  assert.equal(disallowedFile.body.error.code, "FILE_TYPE_NOT_ALLOWED");
  const mismatchedFile = await uploadFile(seller.agent, productId, {
    name: "guide.pdf",
    bytes: PNG_BYTES,
    contentType: "application/pdf",
  });
  assert.equal(mismatchedFile.status, 422);
  assert.equal(mismatchedFile.body.error.code, "FILE_CONTENT_MISMATCH");
  const mismatchedZip = await uploadFile(seller.agent, productId, {
    name: "archive.zip",
    bytes: Buffer.from("not a zip archive"),
    contentType: "application/zip",
  });
  assert.equal(mismatchedZip.status, 422);
  assert.equal(mismatchedZip.body.error.code, "FILE_CONTENT_MISMATCH");

  const oversizedFile = await uploadFile(seller.agent, productId, {
    name: "huge.zip",
    bytes: Buffer.alloc(25 * 1024 * 1024 + 1, 0),
    contentType: "application/zip",
  });
  assert.equal(oversizedFile.status, 413);
  assert.equal(oversizedFile.body.error.code, "PAYLOAD_TOO_LARGE");

  // None of the rejected uploads were persisted.
  const stillOne = await seller.agent.get(`/api/v1/products/manage/${productId}`).expect(200);
  assert.equal(stillOne.body.data.images.length, 1);
  assert.equal(stillOne.body.data.files.length, 0);

  // Validation runs before ownership leaks: a rival uploading invalid data gets 403, not 422.
  const rivalInvalid = await uploadImage(rival.agent, productId, { name: "anim.gif" });
  assert.equal(rivalInvalid.status, 403);

  // Image cap (8) and file cap (5).
  for (let index = 2; index <= 8; index += 1) {
    await uploadImage(seller.agent, productId, { name: `screen-${index}.png` }).expect(201);
  }
  const ninthImage = await uploadImage(seller.agent, productId, { name: "screen-9.png" });
  assert.equal(ninthImage.status, 409);
  assert.equal(ninthImage.body.error.code, "IMAGE_LIMIT_REACHED");

  for (let index = 1; index <= 5; index += 1) {
    await uploadFile(seller.agent, productId, { name: `bundle-${index}.pdf` }).expect(201);
  }
  const sixthFile = await uploadFile(seller.agent, productId, { name: "bundle-6.pdf" });
  assert.equal(sixthFile.status, 409);
  assert.equal(sixthFile.body.error.code, "FILE_LIMIT_REACHED");

  // Cover and alt management on a clean product.
  const second = await createDraftProduct(seller.agent, {
    categoryId: uiCategory.id,
    title: "Cover Management Kit",
    priceMinor: 1800,
  });
  const galleryA = await uploadImage(seller.agent, second.id, { name: "gallery-a.png" }).expect(
    201,
  );
  const galleryB = await uploadImage(seller.agent, second.id, { name: "gallery-b.png" }).expect(
    201,
  );
  const idA = galleryA.body.data.images[0].id;
  const idB = galleryB.body.data.images[1].id;
  assert.equal(galleryB.body.data.images[0].isCover, true);
  assert.equal(galleryB.body.data.images[1].isCover, false);

  // Rival cannot mutate images or files.
  await rival.agent
    .patch(`/api/v1/products/manage/${second.id}/images/${idB}`)
    .send({ alt: "Hijacked" })
    .expect(403);
  await rival.agent.delete(`/api/v1/products/manage/${second.id}/images/${idB}`).expect(403);

  // Image ids are scoped to their product.
  const crossProduct = await seller.agent
    .patch(`/api/v1/products/manage/${productId}/images/${idB}`)
    .send({ cover: true });
  assert.equal(crossProduct.status, 404);
  assert.equal(crossProduct.body.error.code, "IMAGE_NOT_FOUND");

  const coverB = await seller.agent
    .patch(`/api/v1/products/manage/${second.id}/images/${idB}`)
    .send({ cover: true })
    .expect(200);
  assert.equal(coverB.body.data.coverImageId, idB);
  assert.equal(coverB.body.data.images.find((image) => image.id === idB).isCover, true);
  assert.equal(coverB.body.data.images.find((image) => image.id === idA).isCover, false);

  const altA = await seller.agent
    .patch(`/api/v1/products/manage/${second.id}/images/${idA}`)
    .send({ alt: "Alternate colourway" })
    .expect(200);
  assert.equal(altA.body.data.images.find((image) => image.id === idA).alt, "Alternate colourway");
  assert.equal(altA.body.data.coverImageId, idB);

  const coverNone = await seller.agent
    .patch(`/api/v1/products/manage/${second.id}/images/${idB}`)
    .send({ cover: false })
    .expect(200);
  assert.equal(coverNone.body.data.coverImageId, null);

  const coverA = await seller.agent
    .patch(`/api/v1/products/manage/${second.id}/images/${idA}`)
    .send({ cover: true })
    .expect(200);
  assert.equal(coverA.body.data.coverImageId, idA);

  const removedCover = await seller.agent
    .delete(`/api/v1/products/manage/${second.id}/images/${idA}`)
    .expect(200);
  assert.equal(removedCover.body.data.images.length, 1);
  assert.equal(removedCover.body.data.coverImageId, idB);
  assert.equal(removedCover.body.data.images[0].isCover, true);
  await seller.agent.get(`/api/v1/products/manage/${second.id}/images/${idB}`).expect(404);
  await freshAgent(ctx.app).get(`/api/v1/media/images/${idA}`).expect(404);

  // Private file metadata is manageable by the owner, with no download route exposed.
  const fileUpload = await uploadFile(seller.agent, second.id, {
    name: "source.zip",
    bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]),
  }).expect(201);
  const fileId = fileUpload.body.data.files[0].id;
  assertNoPrivateKeys(fileUpload.body, "managed product files");
  const fileDoc = await ctx.collections.get("productFiles").findOne({ _id: new ObjectId(fileId) });
  assert.ok(fileDoc.storageKey);
  assert.ok(fileDoc.storageKey.startsWith("files/"));
  assert.ok(!JSON.stringify(fileUpload.body).includes(fileDoc.storageKey));

  for (const path of [
    `/api/v1/media/files/${fileId}`,
    `/api/v1/products/manage/${second.id}/files/${fileId}`,
    `/api/v1/products/manage/${second.id}/files/${fileId}/download`,
    `/api/v1/products/${second.id}/files/${fileId}`,
    `/api/v1/files/${fileId}`,
  ]) {
    const response = await freshAgent(ctx.app).get(path);
    assert.equal(response.status, 404, `${path} -> ${response.status}`);
  }
  await rival.agent.delete(`/api/v1/products/manage/${second.id}/files/${fileId}`).expect(403);
  const removedFile = await seller.agent
    .delete(`/api/v1/products/manage/${second.id}/files/${fileId}`)
    .expect(200);
  assert.equal(removedFile.body.data.files.length, 0);

  // Public visibility follows product approval: approve a product and compare anonymous access.
  const publicProduct = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: uiCategory.id,
    title: "Public Access Kit",
    priceMinor: 2600,
    imageName: "public-cover.png",
    fileName: "public-guide.pdf",
  });
  const publicImageId = publicProduct.images[0].id;
  const publicUrl = `/api/v1/media/images/${publicImageId}`;
  const publicBytes = await getBinary(freshAgent(ctx.app), publicUrl);
  assert.equal(publicBytes.status, 200);
  assert.equal(publicBytes.headers["content-type"], "image/png");
  assert.ok(publicBytes.headers["cache-control"].includes("public"));
  assert.ok(Buffer.compare(publicBytes.body, PNG_BYTES) === 0);
  assertNoPrivateKeys(publicProduct, "managed product with media");
  const publicView = await freshAgent(ctx.app)
    .get(`/api/v1/products/${publicProduct.slug}`)
    .expect(200);
  assertNoPrivateKeys(publicView.body, "public product with media");
  assert.deepEqual(Object.keys(publicView.body.data.files[0]).sort(), [
    "extension",
    "mimeType",
    "name",
    "sizeBytes",
  ]);
  assert.equal(publicView.body.data.seller.storeName, "Media Forge");

  // Editing the approved product re-enters review; its image is no longer public.
  await seller.agent
    .patch(`/api/v1/products/${publicProduct.id}`)
    .send({ summary: "An updated summary that triggers a fresh admin review." })
    .expect(200);
  const afterEditAnon = await freshAgent(ctx.app).get(publicUrl);
  assert.equal(afterEditAnon.status, 404);
  const afterEditOwner = await getBinary(seller.agent, publicUrl);
  assert.equal(afterEditOwner.status, 200);

  // Archived products hide their images from everyone except admins.
  const archiveProduct = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: uiCategory.id,
    title: "Archive Image Kit",
    priceMinor: 2200,
    imageName: "archive-cover.png",
    fileName: "archive-guide.pdf",
  });
  const archiveImageUrl = `/api/v1/media/images/${archiveProduct.images[0].id}`;
  await seller.agent.post(`/api/v1/products/${archiveProduct.id}/archive`).expect(200);
  assert.equal((await freshAgent(ctx.app).get(archiveImageUrl)).status, 404);
  assert.equal((await seller.agent.get(archiveImageUrl)).status, 200);
  assert.equal((await admin.agent.get(archiveImageUrl)).status, 200);
});

test("paid sales apply a 10% platform commission, feed seller aggregation reports, and gate reviews to buyers", async () => {
  const seller = await createApprovedSeller(ctx, admin.agent, {
    name: "Tara Top",
    storeName: "Top Shelf Digital",
    description: "Premium productivity kits.",
  });
  const rival = await createApprovedSeller(ctx, admin.agent, {
    name: "Ravi Rival",
    storeName: "Rival Labs",
  });
  const buyerOne = await createBuyer(ctx, { name: "Bella One" });
  const buyerTwo = await createBuyer(ctx, { name: "Ben Two" });
  const pending = await createPendingSeller(ctx, {
    name: "Perry Pending",
    storeName: "Pending Downloads",
  });

  const ledgerKit = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: uiCategory.id,
    title: "Ledger Grid Kit",
    priceMinor: 1999,
  });
  const planner = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: uiCategory.id,
    title: "Studio Planner OS",
    priceMinor: 12345,
  });
  const rivalProduct = await createApprovedProduct(ctx, admin.agent, rival.agent, {
    categoryId: audioCategory.id,
    title: "Rival Synth Pack",
    priceMinor: 4000,
  });

  // No sales yet: aggregations return zeros, not fabricated numbers.
  const zeroDash = await seller.agent.get("/api/v1/seller/dashboard").expect(200);
  assert.equal(zeroDash.body.data.sales.grossSalesMinor, 0);
  assert.equal(zeroDash.body.data.sales.commissionMinor, 0);
  assert.equal(zeroDash.body.data.sales.earningsMinor, 0);
  assert.equal(zeroDash.body.data.sales.paidOrders, 0);
  assert.equal(zeroDash.body.data.sales.unitsSold, 0);
  assert.equal(zeroDash.body.data.catalog.total, 2);
  assert.equal(zeroDash.body.data.catalog.approved, 2);
  assert.equal(zeroDash.body.data.catalog.pendingReview, 0);

  // Pending and rejected users cannot read seller reports.
  for (const path of [
    "/api/v1/seller/dashboard",
    "/api/v1/seller/reports",
    "/api/v1/seller/sales",
    "/api/v1/seller/reviews",
    "/api/v1/seller/profile",
  ]) {
    await pending.agent.get(path).expect(403);
    await buyerOne.agent.get(path).expect(403);
    await admin.agent.get(path).expect(403);
    await freshAgent(ctx.app).get(path).expect(401);
  }

  // Order creation computes commission (half-up) and seller earnings per item.
  const duplicateItems = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: ledgerKit.id }, { productId: ledgerKit.id }] });
  assert.equal(duplicateItems.status, 422);
  const missingProduct = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: new ObjectId().toHexString() }] });
  assert.equal(missingProduct.status, 422);
  assert.equal(missingProduct.body.error.code, "PRODUCT_NOT_AVAILABLE");

  const created = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: ledgerKit.id }, { productId: rivalProduct.id }] })
    .expect(201);
  const orderOne = created.body.data;
  assert.equal(orderOne.status, "pending_payment");
  assert.equal(orderOne.subtotalMinor, 5999);
  assert.equal(orderOne.totalMinor, 5999);
  assert.equal(orderOne.payment.status, "pending");
  assert.equal(orderOne.payment.provider, "sslcommerz");
  assert.deepEqual(
    orderOne.items.map((item) => ({
      productId: item.productId,
      commissionMinor: item.commissionMinor,
      sellerEarningsMinor: item.sellerEarningsMinor,
    })),
    [
      { productId: ledgerKit.id, commissionMinor: 200, sellerEarningsMinor: 1799 },
      { productId: rivalProduct.id, commissionMinor: 400, sellerEarningsMinor: 3600 },
    ],
  );

  // Pending payments do not count as sales.
  const afterPending = await seller.agent.get("/api/v1/seller/dashboard").expect(200);
  assert.equal(afterPending.body.data.sales.grossSalesMinor, 0);
  assert.equal(afterPending.body.data.sales.paidOrders, 0);

  // Order access control.
  await buyerTwo.agent.get(`/api/v1/orders/${orderOne.id}`).expect(403);
  await seller.agent.get(`/api/v1/orders/${orderOne.id}`).expect(403);
  await seller.agent.get("/api/v1/orders").expect(403);
  await admin.agent.get(`/api/v1/orders/${orderOne.id}`).expect(200);
  const buyerList = await buyerOne.agent.get("/api/v1/orders").expect(200);
  assert.ok(buyerList.body.data.some((order) => order.id === orderOne.id));
  for (const item of buyerList.body.data[0].items) {
    assert.ok(Number.isInteger(item.commissionMinor));
    assert.ok(Number.isInteger(item.sellerEarningsMinor));
  }

  // Buyers can cancel unpaid orders; cancelled orders cannot be settled.
  const cancelled = await buyerOne.agent.post(`/api/v1/orders/${orderOne.id}/cancel`).expect(200);
  assert.equal(cancelled.body.data.status, "cancelled");
  assert.equal(cancelled.body.data.payment.status, "expired");
  await buyerTwo.agent.post(`/api/v1/orders/${orderOne.id}/cancel`).expect(403);
  // Cancelled orders can never be paid or settled; the old admin settle route is gone.
  const payCancelled = await buyerOne.agent.post(`/api/v1/orders/${orderOne.id}/pay`);
  assert.equal(payCancelled.status, 409);
  assert.equal(payCancelled.body.error.code, "ORDER_STATE_CONFLICT");
  await admin.agent.post(`/api/v1/orders/${orderOne.id}/settle`).expect(404);
  await buyerOne.agent.post(`/api/v1/orders/${orderOne.id}/cancel`).expect(409);

  // Paid order #1 (buyer one: ledger 1999 + planner 12345).
  const secondOrder = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: ledgerKit.id }, { productId: planner.id }] })
    .expect(201);
  assert.deepEqual(
    secondOrder.body.data.items.map((item) => [item.commissionMinor, item.sellerEarningsMinor]),
    [
      [200, 1799],
      [1235, 11110],
    ],
  );
  // Only the owning buyer can start a payment session; admins and sellers are rejected.
  const otherBuyerPay = await buyerTwo.agent.post(`/api/v1/orders/${secondOrder.body.data.id}/pay`);
  assert.equal(otherBuyerPay.status, 403);
  assert.equal(otherBuyerPay.body.error.code, "FORBIDDEN");
  await seller.agent.post(`/api/v1/orders/${secondOrder.body.data.id}/pay`).expect(403);
  await admin.agent.post(`/api/v1/orders/${secondOrder.body.data.id}/pay`).expect(403);

  const sessionOne = await payExistingOrder(ctx, buyerOne.agent, secondOrder.body.data);
  assert.equal(sessionOne.provider, "sslcommerz");
  const settledOne = await buyerOne.agent
    .get(`/api/v1/orders/${secondOrder.body.data.id}`)
    .expect(200);
  assert.equal(settledOne.body.data.status, "paid");
  assert.equal(settledOne.body.data.payment.status, "succeeded");
  assert.ok(settledOne.body.data.paidAt);
  const payAgain = await buyerOne.agent.post(`/api/v1/orders/${secondOrder.body.data.id}/pay`);
  assert.equal(payAgain.status, 409);
  assert.equal(payAgain.body.error.code, "ORDER_STATE_CONFLICT");

  // Paid order #2 (buyer two: planner 12345).
  const thirdOrder = await buyerTwo.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: planner.id }] })
    .expect(201);
  await payExistingOrder(ctx, buyerTwo.agent, thirdOrder.body.data);

  // Product totalSales is incremented on settlement (trending input).
  const ledgerPublic = await freshAgent(ctx.app)
    .get("/api/v1/products/ledger-grid-kit")
    .expect(200);
  assert.equal(ledgerPublic.body.data.totalSales, 1);
  const plannerPublic = await freshAgent(ctx.app)
    .get("/api/v1/products/studio-planner-os")
    .expect(200);
  assert.equal(plannerPublic.body.data.totalSales, 2);

  // Dashboard aggregation reflects paid orders only, scoped to this seller.
  const dash = await seller.agent.get("/api/v1/seller/dashboard").expect(200);
  const overview = dash.body.data;
  assert.equal(overview.store.storeName, "Top Shelf Digital");
  assert.equal(overview.sales.currency, "USD");
  assert.equal(overview.sales.commissionRateBps, 1000);
  assert.equal(overview.sales.commissionRatePercent, 10);
  assert.equal(overview.sales.sellerEarningsPercent, 90);
  assert.equal(overview.sales.grossSalesMinor, 26689);
  assert.equal(overview.sales.commissionMinor, 2670);
  assert.equal(overview.sales.earningsMinor, 24019);
  assert.equal(overview.sales.unitsSold, 3);
  assert.equal(overview.sales.paidOrders, 2);
  assert.equal(
    overview.sales.grossSalesMinor - overview.sales.commissionMinor,
    overview.sales.earningsMinor,
  );
  assert.equal(overview.catalog.total, 2);
  assert.equal(overview.catalog.approved, 2);
  assert.equal(overview.recentProducts.length, 2);
  assert.equal(overview.recentSales.length, 3);
  assert.ok(
    overview.recentProducts.every((item) =>
      item.coverImageUrl?.startsWith("/api/v1/media/images/"),
    ),
  );
  assertNoPrivateKeys(dash.body, "dashboard");

  // The rival only sees their own (zero) paid sales.
  const rivalDash = await rival.agent.get("/api/v1/seller/dashboard").expect(200);
  assert.equal(rivalDash.body.data.sales.grossSalesMinor, 0);
  assert.equal(rivalDash.body.data.sales.paidOrders, 0);
  assert.equal(rivalDash.body.data.catalog.total, 1);

  // Reports: totals, monthly breakdown, and per-product earnings.
  const reports = await seller.agent.get("/api/v1/seller/reports").expect(200);
  const report = reports.body.data;
  assert.equal(report.currency, "USD");
  assert.equal(report.commissionRatePercent, 10);
  assert.equal(report.sellerEarningsPercent, 90);
  assert.deepEqual(report.summary, {
    grossSalesMinor: 26689,
    commissionMinor: 2670,
    earningsMinor: 24019,
    unitsSold: 3,
    paidOrders: 2,
  });
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  assert.equal(report.monthly.length, 1);
  assert.equal(report.monthly[0].month, month);
  assert.equal(report.monthly[0].grossSalesMinor, 26689);
  assert.equal(report.monthly[0].commissionMinor, 2670);
  assert.equal(report.monthly[0].earningsMinor, 24019);
  assert.equal(report.monthly[0].paidOrders, 2);
  assert.equal(report.products.length, 2);
  assert.equal(report.products[0].productId, planner.id);
  assert.equal(report.products[0].title, "Studio Planner OS");
  assert.equal(report.products[0].slug, "studio-planner-os");
  assert.equal(report.products[0].unitsSold, 2);
  assert.equal(report.products[0].grossSalesMinor, 24690);
  assert.equal(report.products[0].commissionMinor, 2470);
  assert.equal(report.products[0].sellerEarningsMinor, 22220);
  assert.equal(report.products[1].productId, ledgerKit.id);
  assert.equal(report.products[1].sellerEarningsMinor, 1799);

  // Paginated sales ledger with line-level commission. Pages are cut by order,
  // then expanded into the seller's line items from those orders.
  const firstPage = await seller.agent.get("/api/v1/seller/sales?limit=1").expect(200);
  assert.equal(firstPage.body.data.length, 1);
  assert.equal(firstPage.body.pageInfo.hasMore, true);
  assert.ok(firstPage.body.pageInfo.nextCursor);
  assert.equal(firstPage.body.summary.grossSalesMinor, 26689);
  assert.equal(firstPage.body.summary.paidOrders, 2);
  const secondPage = await seller.agent
    .get("/api/v1/seller/sales?limit=1")
    .query({ cursor: firstPage.body.pageInfo.nextCursor })
    .expect(200);
  assert.deepEqual(
    secondPage.body.data.map((sale) => sale.productId).sort(),
    [ledgerKit.id, planner.id].sort(),
  );
  assert.equal(secondPage.body.pageInfo.hasMore, false);
  assert.equal(secondPage.body.pageInfo.nextCursor, null);
  const allSales = [...firstPage.body.data, ...secondPage.body.data];
  assert.equal(allSales.length, 3);
  assert.equal(new Set(allSales.map((sale) => sale.orderNumber)).size, 2);
  assert.ok(allSales.every((sale) => [ledgerKit.id, planner.id].includes(sale.productId)));
  assert.ok(allSales.every((sale) => sale.sellerId === undefined));
  assert.ok(
    allSales.every(
      (sale) => sale.commissionMinor + sale.sellerEarningsMinor === sale.subtotalMinor,
    ),
  );
  assertNoPrivateKeys([firstPage.body, secondPage.body], "sales pages");

  // A seller with no paid sales gets an empty ledger and zero summaries.
  const rivalSales = await rival.agent.get("/api/v1/seller/sales").expect(200);
  assert.deepEqual(rivalSales.body.data, []);
  assert.equal(rivalSales.body.summary.grossSalesMinor, 0);

  // Reviews require a paid order containing the product.
  const notEntitled = await buyerTwo.agent
    .post(`/api/v1/products/${ledgerKit.id}/reviews`)
    .send({ rating: 5, title: "Loved it", body: "Cannot review without buying." });
  assert.equal(notEntitled.status, 409);
  assert.equal(notEntitled.body.error.code, "REVIEW_NOT_ENTITLED");
  await seller.agent
    .post(`/api/v1/products/${ledgerKit.id}/reviews`)
    .send({ rating: 5, title: "Self review", body: "Sellers cannot review." })
    .expect(403);
  await freshAgent(ctx.app)
    .post(`/api/v1/products/${ledgerKit.id}/reviews`)
    .send({ rating: 5, title: "Anon review", body: "Must sign in." })
    .expect(401);

  const reviewOne = await buyerOne.agent
    .post(`/api/v1/products/${ledgerKit.id}/reviews`)
    .send({ rating: 4, title: "Solid kit", body: "Well organised files and clear docs." })
    .expect(201);
  assert.equal(reviewOne.body.data.rating, 4);
  assert.equal(reviewOne.body.data.status, "published");
  const duplicateReview = await buyerOne.agent
    .post(`/api/v1/products/${ledgerKit.id}/reviews`)
    .send({ rating: 3, title: "Again", body: "Second review should fail." });
  assert.equal(duplicateReview.status, 409);
  assert.equal(duplicateReview.body.error.code, "REVIEW_ALREADY_EXISTS");

  const buyerTwoOrder = await buyerTwo.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: ledgerKit.id }] })
    .expect(201);
  await payExistingOrder(ctx, buyerTwo.agent, buyerTwoOrder.body.data);
  const reviewTwo = await buyerTwo.agent
    .post(`/api/v1/products/${ledgerKit.id}/reviews`)
    .send({ rating: 5, title: "Excellent", body: "Exactly what the listing promised." })
    .expect(201);

  // Public review listing and aggregated rating.
  const publicReviews = await freshAgent(ctx.app)
    .get("/api/v1/products/ledger-grid-kit/reviews")
    .expect(200);
  assert.equal(publicReviews.body.data.length, 2);
  const authors = publicReviews.body.data.map((review) => review.authorName).sort();
  assert.deepEqual(authors, ["Bella One", "Ben Two"]);
  assert.ok(publicReviews.body.data.every((review) => !("buyerUserId" in review)));
  assert.ok(publicReviews.body.data.every((review) => !("orderId" in review)));
  assert.ok(publicReviews.body.data.every((review) => !("status" in review)));
  const ratedProduct = await freshAgent(ctx.app)
    .get("/api/v1/products/ledger-grid-kit")
    .expect(200);
  assert.equal(ratedProduct.body.data.ratingAvg, 4.5);
  assert.equal(ratedProduct.body.data.ratingCount, 2);

  // Seller review view is read-only, scoped to their catalog, and summarized.
  const sellerReviews = await seller.agent.get("/api/v1/seller/reviews").expect(200);
  assert.equal(sellerReviews.body.data.length, 2);
  assert.deepEqual(sellerReviews.body.summary, {
    ratingAvg: 4.5,
    ratingCount: 2,
    distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 },
  });
  assert.ok(sellerReviews.body.data.every((review) => !("moderationReason" in review)));
  assert.ok(sellerReviews.body.data.every((review) => review.product.slug === "ledger-grid-kit"));
  const filteredReviews = await seller.agent
    .get(`/api/v1/seller/reviews?productId=${planner.id}`)
    .expect(200);
  assert.deepEqual(filteredReviews.body.data, []);
  assert.equal(filteredReviews.body.summary.ratingCount, 2);
  const foreignReviews = await rival.agent.get(`/api/v1/seller/reviews?productId=${ledgerKit.id}`);
  assert.equal(foreignReviews.status, 404);
  assert.equal(foreignReviews.body.error.code, "PRODUCT_NOT_FOUND");
  await seller.agent
    .patch(`/api/v1/reviews/${reviewOne.body.data.id}`)
    .send({ rating: 1 })
    .expect(403);

  // Admin moderation hides a review everywhere public and updates aggregates.
  const hidden = await admin.agent
    .patch(`/api/v1/reviews/${reviewTwo.body.data.id}`)
    .send({ status: "hidden", moderationReason: "Off-topic promotional content." })
    .expect(200);
  assert.equal(hidden.body.data.status, "hidden");
  await buyerTwo.agent
    .patch(`/api/v1/reviews/${reviewTwo.body.data.id}`)
    .send({ status: "published" })
    .expect(403);

  const afterHide = await freshAgent(ctx.app)
    .get("/api/v1/products/ledger-grid-kit/reviews")
    .expect(200);
  assert.equal(afterHide.body.data.length, 1);
  const productAfterHide = await freshAgent(ctx.app)
    .get("/api/v1/products/ledger-grid-kit")
    .expect(200);
  assert.equal(productAfterHide.body.data.ratingAvg, 4);
  assert.equal(productAfterHide.body.data.ratingCount, 1);

  const sellerAfterHide = await seller.agent.get("/api/v1/seller/reviews").expect(200);
  assert.equal(sellerAfterHide.body.data.length, 2);
  assert.equal(sellerAfterHide.body.summary.ratingAvg, 4);
  assert.equal(sellerAfterHide.body.summary.ratingCount, 1);
  const hiddenOnly = await seller.agent.get("/api/v1/seller/reviews?status=hidden").expect(200);
  assert.equal(hiddenOnly.body.data.length, 1);
  assert.equal(hiddenOnly.body.data[0].status, "hidden");
  assert.ok(!("moderationReason" in hiddenOnly.body.data[0]));

  const recent = await freshAgent(ctx.app).get("/api/v1/reviews/recent?limit=12").expect(200);
  const recentIds = recent.body.data.map((review) => review.id);
  assert.ok(recentIds.includes(reviewOne.body.data.id));
  assert.ok(!recentIds.includes(reviewTwo.body.data.id));
  assert.ok(recent.body.data.every((review) => !("buyerUserId" in review)));
  assert.ok(recent.body.data.every((review) => review.product?.title));

  // Rating rollups flow into the seller dashboard after moderation.
  const finalDash = await seller.agent.get("/api/v1/seller/dashboard").expect(200);
  assert.equal(finalDash.body.data.reviews.ratingAvg, 4);
  assert.equal(finalDash.body.data.reviews.ratingCount, 1);
  assert.equal(finalDash.body.data.catalog.ratingAvg, 4);
  assert.equal(finalDash.body.data.catalog.ratingCount, 1);
  assert.equal(finalDash.body.data.recentReviews.length, 2);

  // Profile stats are aggregated too.
  const profile = await seller.agent.get("/api/v1/seller/profile").expect(200);
  assert.equal(profile.body.data.stats.approvedProducts, 2);
  assert.equal(profile.body.data.sales.earningsMinor, 25818);
  assert.equal(profile.body.data.stats.ratingAvg, 4);

  // A suspended seller immediately loses access to seller tools and order context.
  await admin.agent
    .patch(`/api/v1/users/${seller.user.id}`)
    .send({ status: "suspended", suspensionReason: "Policy review" })
    .expect(200);
  await seller.agent.get("/api/v1/seller/dashboard").expect(401);
  await seller.agent.get("/api/v1/seller/reports").expect(401);
});

test("public catalog supports search, filters, sorting, pagination, and truthful category counts", async () => {
  const seller = await createApprovedSeller(ctx, admin.agent, {
    name: "Pia Public",
    storeName: "Pia's Public Shop",
    description: "Catalog test storefront.",
  });
  const otherSeller = await createApprovedSeller(ctx, admin.agent, {
    name: "Otto Other",
    storeName: "Otto's Outlet",
  });

  const alpha = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: uiCategory.id,
    title: "Alpha Icon Set",
    summary: "Four hundred crisp interface icons in three weights.",
    description:
      "Four hundred crisp interface icons in three weights, delivered as SVG and a Figma library.",
    tags: ["icons", "svg"],
    priceMinor: 1200,
    featured: true,
  });
  const beta = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: fontCategory.id,
    title: "Beta Type Pair",
    summary: "A display and text pairing built for editorial layouts.",
    description:
      "A display and text pairing built for editorial layouts with variable weight axes.",
    tags: ["typography"],
    priceMinor: 4500,
    licenseType: "commercial",
  });
  const gamma = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: audioCategory.id,
    title: "Gamma Audio Pack",
    summary: "Analog drum loops recorded through warm tape saturation.",
    description:
      "Analog drum loops recorded through warm tape saturation, arranged into twelve kits.",
    tags: ["loops", "drums"],
    priceMinor: 2500,
  });
  await createDraftProduct(seller.agent, {
    categoryId: uiCategory.id,
    title: "Hidden Draft Icon Set",
    priceMinor: 100,
  });
  const otherProduct = await createApprovedProduct(ctx, admin.agent, otherSeller.agent, {
    categoryId: audioCategory.id,
    title: "Other Synth Pack",
    priceMinor: 3300,
  });

  const base = `/api/v1/products?seller=${seller.application.slug}`;

  // Seller-scoped catalog returns only this seller's three approved products.
  const all = await freshAgent(ctx.app).get(`${base}&sort=price_asc&limit=10`).expect(200);
  assert.deepEqual(
    all.body.data.map((item) => item.slug),
    [alpha.slug, gamma.slug, beta.slug],
  );
  for (const item of all.body.data) {
    assert.equal("status" in item, false);
    assertNoPrivateKeys(item, "public catalog item");
  }

  const desc = await freshAgent(ctx.app).get(`${base}&sort=price_desc&limit=10`).expect(200);
  assert.deepEqual(
    desc.body.data.map((item) => item.slug),
    [beta.slug, gamma.slug, alpha.slug],
  );

  // Category, tag/text search, rating, features, and price range filters.
  const byCategory = await freshAgent(ctx.app).get(`${base}&category=audio&limit=10`).expect(200);
  assert.deepEqual(
    byCategory.body.data.map((item) => item.slug),
    [gamma.slug],
  );
  const unknownCategory = await freshAgent(ctx.app)
    .get(`${base}&category=does-not-exist`)
    .expect(200);
  assert.deepEqual(unknownCategory.body.data, []);

  const bySearch = await freshAgent(ctx.app).get(`${base}&q=typography`).expect(200);
  assert.deepEqual(
    bySearch.body.data.map((item) => item.slug),
    [beta.slug],
  );
  const noMatch = await freshAgent(ctx.app).get(`${base}&q=unobtainium`).expect(200);
  assert.deepEqual(noMatch.body.data, []);
  const regexInjection = await freshAgent(ctx.app)
    .get(`${base}&q=${encodeURIComponent("(((")}`)
    .expect(200);
  assert.deepEqual(regexInjection.body.data, []);

  const byPrice = await freshAgent(ctx.app)
    .get(`${base}&minPriceMinor=2000&maxPriceMinor=3000`)
    .expect(200);
  assert.deepEqual(
    byPrice.body.data.map((item) => item.slug),
    [gamma.slug],
  );
  const featured = await freshAgent(ctx.app).get(`${base}&featured=true`).expect(200);
  assert.deepEqual(
    featured.body.data.map((item) => item.slug),
    [alpha.slug],
  );
  const highRating = await freshAgent(ctx.app).get(`${base}&minRating=4.5`).expect(200);
  assert.deepEqual(highRating.body.data, []);
  const badRange = await freshAgent(ctx.app).get(`${base}&minPriceMinor=500&maxPriceMinor=100`);
  assert.equal(badRange.status, 422);

  // Cursor pagination is stable and bound to the query.
  const pageOne = await freshAgent(ctx.app).get(`${base}&sort=price_asc&limit=1`).expect(200);
  assert.equal(pageOne.body.data.length, 1);
  assert.equal(pageOne.body.data[0].slug, alpha.slug);
  assert.equal(pageOne.body.pageInfo.hasMore, true);
  const cursor = pageOne.body.pageInfo.nextCursor;
  const pageTwo = await freshAgent(ctx.app)
    .get(`${base}&sort=price_asc&limit=1&cursor=${encodeURIComponent(cursor)}`)
    .expect(200);
  assert.equal(pageTwo.body.data[0].slug, gamma.slug);
  const pageThree = await freshAgent(ctx.app)
    .get(
      `${base}&sort=price_asc&limit=1&cursor=${encodeURIComponent(pageTwo.body.pageInfo.nextCursor)}`,
    )
    .expect(200);
  assert.equal(pageThree.body.data[0].slug, beta.slug);
  assert.equal(pageThree.body.pageInfo.hasMore, false);
  assert.equal(pageThree.body.pageInfo.nextCursor, null);

  const wrongSort = await freshAgent(ctx.app).get(
    `${base}&sort=price_desc&limit=1&cursor=${encodeURIComponent(cursor)}`,
  );
  assert.equal(wrongSort.status, 400);
  assert.equal(wrongSort.body.error.code, "INVALID_CURSOR");
  const wrongFilter = await freshAgent(ctx.app).get(
    `${base}&sort=price_asc&limit=1&category=audio&cursor=${encodeURIComponent(cursor)}`,
  );
  assert.equal(wrongFilter.status, 400);
  const garbageCursor = await freshAgent(ctx.app).get(`${base}&cursor=not-a-cursor`);
  assert.equal(garbageCursor.status, 400);
  const badLimit = await freshAgent(ctx.app).get(`${base}&limit=0`);
  assert.equal(badLimit.status, 422);
  const badSort = await freshAgent(ctx.app).get(`${base}&sort=cheapest`);
  assert.equal(badSort.status, 422);

  // Unapproved products are never reachable by slug.
  await freshAgent(ctx.app).get("/api/v1/products/hidden-draft-icon-set").expect(404);
  await freshAgent(ctx.app).get(`/api/v1/products/${alpha.id}`).expect(404);
  const detail = await freshAgent(ctx.app).get(`/api/v1/products/${alpha.slug}`).expect(200);
  assert.equal(detail.body.data.priceMinor, 1200);
  assert.equal(detail.body.data.seller.slug, seller.application.slug);
  assert.equal(detail.body.data.seller.storeName, "Pia's Public Shop");
  assert.equal(detail.body.data.category.slug, "ui-kits");
  assert.deepEqual(detail.body.data.tags, ["icons", "svg"]);
  assert.equal(detail.body.data.images.length, 1);
  assert.ok(detail.body.data.images[0].url.startsWith("/api/v1/media/images/"));
  assert.equal(detail.body.data.files[0].name, "guide.pdf");

  // Categories report counts of approved products only.
  const categories = await freshAgent(ctx.app).get("/api/v1/categories").expect(200);
  const bySlug = new Map(categories.body.data.map((category) => [category.slug, category]));
  const approvedIn = (category) =>
    ctx.collections.get("products").countDocuments({
      categoryId: new ObjectId(category.id),
      status: "approved",
    });
  for (const category of [uiCategory, audioCategory, fontCategory]) {
    assert.equal(bySlug.get(category.slug).productCount, await approvedIn(category));
  }
  assert.equal(bySlug.get("fonts").productCount, 1);
  assert.ok(bySlug.get("ui-kits").productCount >= 3);
  assert.ok(bySlug.get("audio").productCount >= 2);

  // Public seller listing uses real aggregates from approved products.
  const sellers = await freshAgent(ctx.app).get("/api/v1/sellers?limit=12").expect(200);
  const listed = sellers.body.data.find((item) => item.slug === seller.application.slug);
  assert.ok(listed);
  assert.equal(listed.productCount, 3);
  assert.equal(listed.ownerName, "Pia Public");
  assert.ok(!("userId" in listed));
  assert.ok(!("email" in listed));
  const other = await freshAgent(ctx.app)
    .get(`/api/v1/sellers/${otherSeller.application.slug}`)
    .expect(200);
  assert.equal(other.body.data.productCount, 1);

  // Only admins can manage categories.
  await freshAgent(ctx.app)
    .post("/api/v1/categories")
    .send({ name: "Forbidden", slug: "forbidden" })
    .expect(401);
  await seller.agent
    .post("/api/v1/categories")
    .send({ name: "Forbidden", slug: "forbidden" })
    .expect(403);
  await freshAgent(ctx.app).delete(`/api/v1/categories/${uiCategory.id}`).expect(401);
  const otherCreated = otherProduct;
  assert.ok(otherCreated.id);

  // Malformed JSON produces the standard error envelope.
  const invalidJson = await freshAgent(ctx.app)
    .post("/api/v1/products")
    .set("Content-Type", "application/json")
    .send("{ not json");
  assert.equal(invalidJson.status, 400);
  assert.equal(invalidJson.body.error.code, "INVALID_JSON");
  assert.ok(invalidJson.body.error.requestId);
});

test("compare-at pricing and highlight features are validated, exposed, and never change the charged price", async () => {
  const seller = await createApprovedSeller(ctx, admin.agent, {
    name: "Cleo Craft",
    storeName: "Cleo Templates",
    description: "Responsive website templates.",
  });
  const buyer = await createBuyer(ctx, { name: "Riley Render" });

  const base = {
    categoryId: uiCategory.id,
    title: "Sale Template",
    summary: LONG_SUMMARY,
    description: LONG_DESCRIPTION,
    priceMinor: 1800,
    licenseType: "commercial",
  };

  // Compare-at must be strictly higher than the price buyers pay.
  for (const compareAtPriceMinor of [1800, 1500, 0, -100]) {
    const invalid = await seller.agent
      .post("/api/v1/products")
      .send({ ...base, compareAtPriceMinor });
    assert.equal(invalid.status, 422, JSON.stringify(invalid.body));
    assert.equal(invalid.body.error.code, "VALIDATION_ERROR");
  }

  // At most six features, each 2-60 characters after trimming.
  const tooMany = await seller.agent
    .post("/api/v1/products")
    .send({ ...base, features: ["One", "Two", "Three", "Four", "Five", "Six", "Seven"] });
  assert.equal(tooMany.status, 422);
  const tooLong = await seller.agent
    .post("/api/v1/products")
    .send({ ...base, features: ["x".repeat(61)] });
  assert.equal(tooLong.status, 422);
  const tooShort = await seller.agent.post("/api/v1/products").send({ ...base, features: ["x"] });
  assert.equal(tooShort.status, 422);

  const created = await seller.agent
    .post("/api/v1/products")
    .send({
      ...base,
      title: "Modern Sale Template",
      compareAtPriceMinor: 2500,
      features: ["  Fully Responsive ", "Easy to Customize", "Clean & Modern Design"],
    })
    .expect(201);
  const product = created.body.data;
  assert.equal(product.priceMinor, 1800);
  assert.equal(product.compareAtPriceMinor, 2500);
  assert.deepEqual(product.features, [
    "Fully Responsive",
    "Easy to Customize",
    "Clean & Modern Design",
  ]);

  // A partial update that pushes the price at or above the stored compare-at is rejected.
  const aboveCompareAt = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ priceMinor: 2600 });
  assert.equal(aboveCompareAt.status, 422);
  assert.equal(aboveCompareAt.body.error.code, "COMPARE_AT_PRICE_INVALID");
  const equalCompareAt = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ priceMinor: 2500 });
  assert.equal(equalCompareAt.status, 422);
  assert.equal(equalCompareAt.body.error.code, "COMPARE_AT_PRICE_INVALID");

  // Clearing the compare-at price and changing other fields in the same patch is allowed.
  const cleared = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ compareAtPriceMinor: null, priceMinor: 2600, features: [] })
    .expect(200);
  assert.equal(cleared.body.data.compareAtPriceMinor, null);
  assert.equal(cleared.body.data.priceMinor, 2600);
  assert.deepEqual(cleared.body.data.features, []);
  const reprice = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ priceMinor: 1800, compareAtPriceMinor: 2500, features: ["Fully Responsive"] })
    .expect(200);
  assert.equal(reprice.body.data.compareAtPriceMinor, 2500);
  assert.equal(reprice.body.data.revision, 1);

  // Products created without the optional fields get safe defaults.
  const plain = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: uiCategory.id,
    title: "Plain Template",
    priceMinor: 900,
  });
  assert.equal(plain.compareAtPriceMinor, null);
  assert.deepEqual(plain.features, []);
  const plainPublic = await freshAgent(ctx.app).get(`/api/v1/products/${plain.slug}`).expect(200);
  assert.equal(plainPublic.body.data.compareAtPriceMinor, null);
  assert.deepEqual(plainPublic.body.data.features, []);

  // Publish the sale product.
  await uploadImage(seller.agent, product.id).expect(201);
  await uploadFile(seller.agent, product.id).expect(201);
  await seller.agent.post(`/api/v1/products/${product.id}/submit`).expect(200);
  const approved = await admin.agent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: 1 })
    .expect(200);
  assert.equal(approved.body.data.status, "approved");

  // Public detail exposes the storefront fields, and quotes charge only priceMinor.
  const detail = await freshAgent(ctx.app).get(`/api/v1/products/${product.slug}`).expect(200);
  assert.equal(detail.body.data.priceMinor, 1800);
  assert.equal(detail.body.data.compareAtPriceMinor, 2500);
  assert.deepEqual(detail.body.data.features, ["Fully Responsive"]);
  const quote = await buyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: product.id }] })
    .expect(200);
  assert.equal(quote.body.data.subtotalMinor, 1800);
  assert.equal(quote.body.data.totalMinor, 1800);
  assert.equal(quote.body.data.items[0].priceMinor, 1800);

  // Compare-at behaves like price: a sale tweak stays live without re-review.
  const saleEdit = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ compareAtPriceMinor: 3000 })
    .expect(200);
  assert.equal(saleEdit.body.data.status, "approved");
  assert.equal(saleEdit.body.data.compareAtPriceMinor, 3000);
  assert.equal(saleEdit.body.data.revision, 1);

  // Highlight features are marketing copy: editing them on a live product returns it to review.
  const featureEdit = await seller.agent
    .patch(`/api/v1/products/${product.id}`)
    .send({ features: ["Fully Responsive", "New Feature"] })
    .expect(200);
  assert.equal(featureEdit.body.data.status, "pending_review");
  assert.equal(featureEdit.body.data.featured, false);
  assert.equal(featureEdit.body.data.revision, 2);
  assert.deepEqual(featureEdit.body.data.features, ["Fully Responsive", "New Feature"]);
  await freshAgent(ctx.app).get(`/api/v1/products/${product.slug}`).expect(404);
});
