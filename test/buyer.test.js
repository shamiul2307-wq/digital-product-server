import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { ObjectId } from "mongodb";
import {
  PDF_BYTES,
  ZIP_BYTES,
  createAdmin,
  createApprovedProduct,
  createApprovedSeller,
  createBuyer,
  createCategory,
  createTestContext,
  freshAgent,
  payExistingOrder,
  uploadFile,
} from "./helpers.js";

const ctx = await createTestContext();
let admin;
let category;

const STORAGE_KEY_PATTERN = /(storageKey|fileIds|imageIds|files\/[0-9a-f-]{36}|\.storage)/;

function assertNoPrivateKeys(value, label = "response") {
  const text = JSON.stringify(value);
  assert.ok(!STORAGE_KEY_PATTERN.test(text), `${label} leaked private storage metadata`);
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
  category = await createCategory(admin.agent, {
    name: "UI Kits",
    slug: "ui-kits",
    description: "Dashboards, components, and design systems.",
  });
});

after(async () => {
  await ctx.teardown();
});

test("buyer dashboard, downloads, reviews, and profile are backed by real data and enforce ownership", async () => {
  const seller = await createApprovedSeller(ctx, admin.agent, {
    name: "Tara Top",
    storeName: "Top Shelf Digital",
    description: "Premium productivity kits.",
  });
  const buyerOne = await createBuyer(ctx, { name: "Bella Buyer" });
  const buyerTwo = await createBuyer(ctx, { name: "Ben Buyer" });

  const kit = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: category.id,
    title: "Ledger Grid Kit",
    priceMinor: 1999,
  });
  const kitExtra = await uploadFile(seller.agent, kit.id, {
    name: "bonus.zip",
    bytes: ZIP_BYTES,
    contentType: "application/zip",
  }).expect(201);
  // Editing a live listing's files requires a fresh admin approval.
  await admin.agent
    .post(`/api/v1/products/${kit.id}/review`)
    .send({ decision: "approve", revision: kitExtra.body.data.revision, featured: false })
    .expect(200);
  const planner = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: category.id,
    title: "Studio Planner OS",
    priceMinor: 12345,
  });

  // Role checks for every buyer tool.
  const buyerPaths = ["/api/v1/buyer/dashboard", "/api/v1/buyer/profile", "/api/v1/buyer/reviews"];
  for (const path of buyerPaths) {
    await freshAgent(ctx.app).get(path).expect(401);
    await seller.agent.get(path).expect(403);
    await admin.agent.get(path).expect(403);
  }
  await freshAgent(ctx.app).patch("/api/v1/buyer/profile").send({ name: "Anon" }).expect(401);
  await seller.agent.patch("/api/v1/buyer/profile").send({ name: "Seller rename" }).expect(403);
  await admin.agent.patch("/api/v1/buyer/profile").send({ name: "Admin rename" }).expect(403);

  // Real orders in several states for buyer one.
  const paidOrder = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kit.id }, { productId: planner.id }] })
    .expect(201);
  await payExistingOrder(ctx, buyerOne.agent, paidOrder.body.data);

  const cancelledOrder = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: planner.id }] })
    .expect(201);
  await buyerOne.agent.post(`/api/v1/orders/${cancelledOrder.body.data.id}/cancel`).expect(200);

  const pendingOrder = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kit.id }] })
    .expect(201);

  const buyerTwoOrder = await buyerTwo.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kit.id }] })
    .expect(201);
  await payExistingOrder(ctx, buyerTwo.agent, buyerTwoOrder.body.data);

  // Dashboard reflects only buyer one's real orders and zero fabricated stats.
  const dashResponse = await buyerOne.agent.get("/api/v1/buyer/dashboard").expect(200);
  const dashboard = dashResponse.body.data;
  assert.equal(dashboard.buyer.id, buyerOne.user.id);
  assert.equal(dashboard.buyer.name, "Bella Buyer");
  assert.equal(dashboard.buyer.email, buyerOne.user.email);
  assert.ok(dashboard.buyer.memberSince);
  assert.ok(!Number.isNaN(new Date(dashboard.buyer.memberSince).getTime()));
  assert.equal(dashboard.currency, "USD");
  assert.deepEqual(dashboard.totals, {
    orders: 3,
    paidOrders: 1,
    pendingPaymentOrders: 1,
    cancelledOrders: 1,
    refundedOrders: 0,
    purchasedItems: 2,
    totalSpentMinor: 14344,
    pendingTotalMinor: 1999,
    refundedMinor: 0,
  });
  assert.equal(dashboard.downloads.availableFiles, 3);
  assert.equal(dashboard.downloads.downloadedFiles, 0);
  assert.equal(dashboard.downloads.totalDownloads, 0);
  assert.equal(dashboard.downloads.lastDownloadedAt, null);
  assert.equal(dashboard.downloads.items.length, 3);
  assert.deepEqual(dashboard.reviews, {
    total: 0,
    published: 0,
    hidden: 0,
    removed: 0,
    averageRating: 0,
    distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    reviewableProducts: 2,
  });
  assert.equal(dashboard.recentPurchases.length, 3);
  assert.equal(dashboard.recentPurchases[0].id, pendingOrder.body.data.id);
  assert.equal(dashboard.recentPurchases[1].id, cancelledOrder.body.data.id);
  assert.equal(dashboard.recentPurchases[2].id, paidOrder.body.data.id);
  assert.equal(dashboard.recentPurchases[0].payment.status, "pending");
  assert.equal(dashboard.recentPurchases[1].payment.status, "expired");
  assert.equal(dashboard.recentPurchases[2].payment.status, "succeeded");
  assertNoPrivateKeys(dashResponse.body, "buyer dashboard");

  const pdfItem = dashboard.downloads.items.find(
    (item) => item.productId === kit.id && item.name === "guide.pdf",
  );
  const zipItem = dashboard.downloads.items.find(
    (item) => item.productId === kit.id && item.name === "bonus.zip",
  );
  const plannerItem = dashboard.downloads.items.find((item) => item.productId === planner.id);
  assert.ok(pdfItem && zipItem && plannerItem);
  for (const item of [pdfItem, zipItem, plannerItem]) {
    assert.equal(item.orderId, paidOrder.body.data.id);
    assert.equal(item.orderNumber, paidOrder.body.data.orderNumber);
    assert.equal(item.downloadCount, 0);
    assert.equal(item.lastDownloadedAt, null);
    assert.equal(
      item.downloadUrl,
      `/api/v1/buyer/downloads/${paidOrder.body.data.id}/${item.productId}/${item.fileId}`,
    );
  }
  assert.equal(pdfItem.productSlug, "ledger-grid-kit");
  assert.equal(pdfItem.productTitle, "Ledger Grid Kit");
  assert.equal(pdfItem.extension, "pdf");
  assert.equal(pdfItem.mimeType, "application/pdf");
  assert.equal(pdfItem.sizeBytes, PDF_BYTES.length);
  assert.equal(zipItem.extension, "zip");
  assert.equal(zipItem.mimeType, "application/zip");
  assert.equal(plannerItem.productSlug, "studio-planner-os");

  // Buyer two only sees their own single paid order and kit files.
  const dashTwo = await buyerTwo.agent.get("/api/v1/buyer/dashboard").expect(200);
  assert.equal(dashTwo.body.data.totals.orders, 1);
  assert.equal(dashTwo.body.data.totals.paidOrders, 1);
  assert.equal(dashTwo.body.data.totals.totalSpentMinor, 1999);
  assert.equal(dashTwo.body.data.totals.pendingPaymentOrders, 0);
  assert.equal(dashTwo.body.data.downloads.availableFiles, 2);
  assert.equal(dashTwo.body.data.reviews.total, 0);
  assert.equal(dashTwo.body.data.reviews.reviewableProducts, 1);
  assert.equal(dashTwo.body.data.recentPurchases.length, 1);
  assert.equal(dashTwo.body.data.recentPurchases[0].buyerUserId, buyerTwo.user.id);
  assert.ok(dashTwo.body.data.downloads.items.every((item) => item.productId === kit.id));
  assertNoPrivateKeys(dashTwo.body, "buyer two dashboard");

  // Download entitlement matrix.
  await freshAgent(ctx.app).get(pdfItem.downloadUrl).expect(401);
  await seller.agent.get(pdfItem.downloadUrl).expect(403);
  await admin.agent.get(pdfItem.downloadUrl).expect(403);

  const foreignDownload = await buyerTwo.agent.get(pdfItem.downloadUrl);
  assert.equal(foreignDownload.status, 404);
  assert.equal(foreignDownload.body.error.code, "DOWNLOAD_NOT_AVAILABLE");
  assertNoPrivateKeys(foreignDownload.body, "foreign download error");

  const unpaidDownload = await buyerOne.agent.get(
    `/api/v1/buyer/downloads/${pendingOrder.body.data.id}/${kit.id}/${pdfItem.fileId}`,
  );
  assert.equal(unpaidDownload.status, 404);
  assert.equal(unpaidDownload.body.error.code, "DOWNLOAD_NOT_AVAILABLE");

  const cancelledDownload = await buyerOne.agent.get(
    `/api/v1/buyer/downloads/${cancelledOrder.body.data.id}/${planner.id}/${plannerItem.fileId}`,
  );
  assert.equal(cancelledDownload.status, 404);
  assert.equal(cancelledDownload.body.error.code, "DOWNLOAD_NOT_AVAILABLE");

  const missingFile = await buyerOne.agent.get(
    `/api/v1/buyer/downloads/${paidOrder.body.data.id}/${kit.id}/${new ObjectId().toHexString()}`,
  );
  assert.equal(missingFile.status, 404);
  assert.equal(missingFile.body.error.code, "DOWNLOAD_NOT_AVAILABLE");

  const mismatchedFile = await buyerOne.agent.get(
    `/api/v1/buyer/downloads/${paidOrder.body.data.id}/${kit.id}/${plannerItem.fileId}`,
  );
  assert.equal(mismatchedFile.status, 404);
  assert.equal(mismatchedFile.body.error.code, "DOWNLOAD_NOT_AVAILABLE");

  // Paid owner downloads real bytes with safe attachment headers.
  const pdfDownload = await getBinary(buyerOne.agent, pdfItem.downloadUrl);
  assert.equal(pdfDownload.status, 200);
  assert.equal(pdfDownload.headers["content-type"], "application/pdf");
  assert.equal(pdfDownload.headers["content-length"], String(PDF_BYTES.length));
  assert.equal(pdfDownload.headers["cache-control"], "private, no-store");
  assert.equal(pdfDownload.headers["x-content-type-options"], "nosniff");
  assert.ok(
    pdfDownload.headers["content-disposition"].startsWith('attachment; filename="guide.pdf"'),
  );
  assert.ok(pdfDownload.headers["content-disposition"].includes("filename*=UTF-8''guide.pdf"));
  assert.equal(Buffer.compare(pdfDownload.body, PDF_BYTES), 0);
  assertNoPrivateKeys(pdfDownload.headers, "download headers");

  const zipDownload = await getBinary(buyerOne.agent, zipItem.downloadUrl);
  assert.equal(zipDownload.status, 200);
  assert.equal(zipDownload.headers["content-type"], "application/zip");
  assert.equal(Buffer.compare(zipDownload.body, ZIP_BYTES), 0);

  const plannerDownload = await getBinary(buyerOne.agent, plannerItem.downloadUrl);
  assert.equal(plannerDownload.status, 200);
  assert.equal(Buffer.compare(plannerDownload.body, PDF_BYTES), 0);

  // Repeat download increments counts without duplicating accessible files.
  const repeatPdf = await getBinary(buyerOne.agent, pdfItem.downloadUrl);
  assert.equal(repeatPdf.status, 200);
  assert.equal(Buffer.compare(repeatPdf.body, PDF_BYTES), 0);

  // Buyer two can download the same product through their own paid order.
  const buyerTwoDownload = await getBinary(
    buyerTwo.agent,
    `/api/v1/buyer/downloads/${buyerTwoOrder.body.data.id}/${kit.id}/${pdfItem.fileId}`,
  );
  assert.equal(buyerTwoDownload.status, 200);
  assert.equal(Buffer.compare(buyerTwoDownload.body, PDF_BYTES), 0);

  const dashAfter = (await buyerOne.agent.get("/api/v1/buyer/dashboard").expect(200)).body.data;
  assert.equal(dashAfter.downloads.availableFiles, 3);
  assert.equal(dashAfter.downloads.downloadedFiles, 3);
  assert.equal(dashAfter.downloads.totalDownloads, 4);
  assert.ok(dashAfter.downloads.lastDownloadedAt);
  const pdfAfter = dashAfter.downloads.items.find((item) => item.fileId === pdfItem.fileId);
  const zipAfter = dashAfter.downloads.items.find((item) => item.fileId === zipItem.fileId);
  const plannerAfter = dashAfter.downloads.items.find((item) => item.fileId === plannerItem.fileId);
  assert.equal(pdfAfter.downloadCount, 2);
  assert.ok(pdfAfter.lastDownloadedAt);
  assert.equal(zipAfter.downloadCount, 1);
  assert.equal(plannerAfter.downloadCount, 1);
  assertNoPrivateKeys(dashAfter, "dashboard after downloads");

  const dashTwoAfter = await buyerTwo.agent.get("/api/v1/buyer/dashboard").expect(200);
  assert.equal(dashTwoAfter.body.data.downloads.totalDownloads, 1);
  assert.equal(dashTwoAfter.body.data.downloads.downloadedFiles, 1);
  assert.equal(dashTwoAfter.body.data.downloads.availableFiles, 2);

  // Download events are persisted per buyer and never contain storage keys.
  const eventsCollection = ctx.collections.get("downloadEvents");
  const buyerOneEvents = await eventsCollection
    .find({ buyerUserId: new ObjectId(buyerOne.user.id) })
    .toArray();
  assert.equal(buyerOneEvents.length, 4);
  for (const event of buyerOneEvents) {
    assert.ok(event.orderId instanceof ObjectId);
    assert.ok(event.productId instanceof ObjectId);
    assert.ok(event.fileId instanceof ObjectId);
    assert.ok(event.downloadedAt instanceof Date);
    assert.ok(event.createdAt instanceof Date);
    assert.ok(!("storageKey" in event));
  }
  assert.equal(
    await eventsCollection.countDocuments({ buyerUserId: new ObjectId(buyerTwo.user.id) }),
    1,
  );

  // Buyer review listing starts empty with purchased products ready to review.
  const reviewsStart = await buyerOne.agent.get("/api/v1/buyer/reviews").expect(200);
  assert.deepEqual(reviewsStart.body.data, []);
  assert.deepEqual(reviewsStart.body.pageInfo, { nextCursor: null, hasMore: false });
  assert.deepEqual(reviewsStart.body.summary, {
    total: 0,
    published: 0,
    hidden: 0,
    removed: 0,
    averageRating: 0,
    distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    reviewableProducts: 2,
  });
  assert.equal(reviewsStart.body.purchasedProducts.length, 2);
  const kitPurchase = reviewsStart.body.purchasedProducts.find(
    (product) => product.productId === kit.id,
  );
  assert.equal(kitPurchase.title, "Ledger Grid Kit");
  assert.equal(kitPurchase.slug, "ledger-grid-kit");
  assert.equal(kitPurchase.orderId, paidOrder.body.data.id);
  assert.equal(kitPurchase.orderNumber, paidOrder.body.data.orderNumber);
  assert.ok(kitPurchase.paidAt);
  assert.ok(kitPurchase.purchasedAt);
  assert.equal(kitPurchase.licenseType, "personal");
  assert.equal(kitPurchase.reviewId, null);
  assert.equal(kitPurchase.canReview, true);
  assert.equal(kitPurchase.reason, null);
  assertNoPrivateKeys(reviewsStart.body, "buyer reviews start");

  // Only verified purchasers can review; one review per buyer per product.
  const notEntitled = await buyerTwo.agent
    .post(`/api/v1/products/${planner.id}/reviews`)
    .send({ rating: 5, title: "Did not buy", body: "Should not be allowed." });
  assert.equal(notEntitled.status, 409);
  assert.equal(notEntitled.body.error.code, "REVIEW_NOT_ENTITLED");

  const kitReview = await buyerOne.agent
    .post(`/api/v1/products/${kit.id}/reviews`)
    .send({ rating: 4, title: "Solid kit", body: "Well organised files and clear docs." })
    .expect(201);
  const kitReviewId = kitReview.body.data.id;
  assert.equal(kitReview.body.data.status, "published");
  await buyerOne.agent
    .post(`/api/v1/products/${kit.id}/reviews`)
    .send({ rating: 3, title: "Again", body: "Duplicate should fail." })
    .expect(409);
  const kitPublic = await freshAgent(ctx.app).get("/api/v1/products/ledger-grid-kit").expect(200);
  assert.equal(kitPublic.body.data.ratingAvg, 4);
  assert.equal(kitPublic.body.data.ratingCount, 1);

  const reviewsOne = await buyerOne.agent.get("/api/v1/buyer/reviews").expect(200);
  assert.equal(reviewsOne.body.data.length, 1);
  const ownKitReview = reviewsOne.body.data[0];
  assert.equal(ownKitReview.id, kitReviewId);
  assert.deepEqual(ownKitReview.product, {
    id: kit.id,
    title: "Ledger Grid Kit",
    slug: "ledger-grid-kit",
  });
  assert.equal(ownKitReview.orderNumber, paidOrder.body.data.orderNumber);
  assert.equal(ownKitReview.status, "published");
  assert.equal(ownKitReview.editedAt, null);
  assert.ok(!("moderationReason" in ownKitReview));
  assert.ok(!("buyerUserId" in ownKitReview));
  assert.deepEqual(reviewsOne.body.summary, {
    total: 1,
    published: 1,
    hidden: 0,
    removed: 0,
    averageRating: 4,
    distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 },
    reviewableProducts: 1,
  });
  const kitPurchaseAfter = reviewsOne.body.purchasedProducts.find(
    (product) => product.productId === kit.id,
  );
  assert.equal(kitPurchaseAfter.canReview, false);
  assert.equal(kitPurchaseAfter.reason, "already_reviewed");
  assert.equal(kitPurchaseAfter.reviewId, kitReviewId);
  assert.equal(
    reviewsOne.body.purchasedProducts.find((product) => product.productId === planner.id).canReview,
    true,
  );

  const plannerReview = await buyerOne.agent
    .post(`/api/v1/products/${planner.id}/reviews`)
    .send({ rating: 2, title: "Not for me", body: "Layout did not fit my workflow." })
    .expect(201);
  const plannerReviewId = plannerReview.body.data.id;

  const reviewsTwo = await buyerOne.agent.get("/api/v1/buyer/reviews").expect(200);
  assert.equal(reviewsTwo.body.data.length, 2);
  assert.deepEqual(reviewsTwo.body.summary, {
    total: 2,
    published: 2,
    hidden: 0,
    removed: 0,
    averageRating: 3,
    distribution: { 1: 0, 2: 1, 3: 0, 4: 1, 5: 0 },
    reviewableProducts: 0,
  });
  assert.ok(reviewsTwo.body.purchasedProducts.every((product) => !product.canReview));

  // Buyer review pagination with stable cursors.
  const firstReviewPage = await buyerOne.agent.get("/api/v1/buyer/reviews?limit=1").expect(200);
  assert.equal(firstReviewPage.body.data.length, 1);
  assert.equal(firstReviewPage.body.pageInfo.hasMore, true);
  assert.ok(firstReviewPage.body.pageInfo.nextCursor);
  const secondReviewPage = await buyerOne.agent
    .get("/api/v1/buyer/reviews?limit=1")
    .query({ cursor: firstReviewPage.body.pageInfo.nextCursor })
    .expect(200);
  assert.equal(secondReviewPage.body.data.length, 1);
  assert.equal(secondReviewPage.body.pageInfo.hasMore, false);
  assert.notEqual(secondReviewPage.body.data[0].id, firstReviewPage.body.data[0].id);

  // Buyer updates own review; moderation fields stay admin-only.
  const updatedReview = await buyerOne.agent
    .patch(`/api/v1/reviews/${plannerReviewId}`)
    .send({ rating: 5, title: "Actually great", body: "Changed my mind after a week." })
    .expect(200);
  assert.equal(updatedReview.body.data.rating, 5);
  assert.ok(updatedReview.body.data.editedAt);
  const plannerPublic = await freshAgent(ctx.app)
    .get("/api/v1/products/studio-planner-os")
    .expect(200);
  assert.equal(plannerPublic.body.data.ratingAvg, 5);
  assert.equal(plannerPublic.body.data.ratingCount, 1);
  await buyerTwo.agent.patch(`/api/v1/reviews/${kitReviewId}`).send({ rating: 1 }).expect(403);
  await seller.agent.patch(`/api/v1/reviews/${kitReviewId}`).send({ rating: 1 }).expect(403);
  await buyerOne.agent
    .patch(`/api/v1/reviews/${kitReviewId}`)
    .send({ status: "hidden", moderationReason: "Trying to self-moderate." })
    .expect(403);

  // Buyers delete only their own reviews; deleting frees the review slot.
  await freshAgent(ctx.app).delete(`/api/v1/reviews/${plannerReviewId}`).expect(401);
  await seller.agent.delete(`/api/v1/reviews/${plannerReviewId}`).expect(403);
  await buyerTwo.agent.delete(`/api/v1/reviews/${plannerReviewId}`).expect(403);
  const deletedReview = await buyerOne.agent
    .delete(`/api/v1/reviews/${plannerReviewId}`)
    .expect(200);
  assert.deepEqual(deletedReview.body.data, {
    id: plannerReviewId,
    productId: planner.id,
  });
  const plannerAfterDelete = await freshAgent(ctx.app)
    .get("/api/v1/products/studio-planner-os")
    .expect(200);
  assert.equal(plannerAfterDelete.body.data.ratingAvg, 0);
  assert.equal(plannerAfterDelete.body.data.ratingCount, 0);

  const reviewsAfterDelete = await buyerOne.agent.get("/api/v1/buyer/reviews").expect(200);
  assert.equal(reviewsAfterDelete.body.data.length, 1);
  assert.equal(reviewsAfterDelete.body.summary.total, 1);
  assert.equal(reviewsAfterDelete.body.summary.reviewableProducts, 1);
  const plannerPurchase = reviewsAfterDelete.body.purchasedProducts.find(
    (product) => product.productId === planner.id,
  );
  assert.equal(plannerPurchase.reviewId, null);
  assert.equal(plannerPurchase.canReview, true);
  assert.equal(plannerPurchase.reason, null);

  const plannerReviewAgain = await buyerOne.agent
    .post(`/api/v1/products/${planner.id}/reviews`)
    .send({ rating: 5, title: "Second take", body: "Much better once I customised it." })
    .expect(201);
  const plannerReviewAgainId = plannerReviewAgain.body.data.id;

  // Admin moderation still hides reviews and flows into buyer summaries.
  const hiddenReview = await admin.agent
    .patch(`/api/v1/reviews/${kitReviewId}`)
    .send({ status: "hidden", moderationReason: "Off-topic promotional content." })
    .expect(200);
  assert.equal(hiddenReview.body.data.status, "hidden");
  await buyerOne.agent.patch(`/api/v1/reviews/${kitReviewId}`).send({ rating: 1 }).expect(409);

  const kitAfterHide = await freshAgent(ctx.app)
    .get("/api/v1/products/ledger-grid-kit")
    .expect(200);
  assert.equal(kitAfterHide.body.data.ratingAvg, 0);
  assert.equal(kitAfterHide.body.data.ratingCount, 0);

  const reviewsModerated = await buyerOne.agent.get("/api/v1/buyer/reviews").expect(200);
  assert.equal(reviewsModerated.body.data.length, 2);
  const hiddenItem = reviewsModerated.body.data.find((review) => review.id === kitReviewId);
  assert.equal(hiddenItem.status, "hidden");
  assert.ok(!("moderationReason" in hiddenItem));
  assert.deepEqual(reviewsModerated.body.summary, {
    total: 2,
    published: 1,
    hidden: 1,
    removed: 0,
    averageRating: 4.5,
    distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 },
    reviewableProducts: 0,
  });

  const hiddenFilter = await buyerOne.agent.get("/api/v1/buyer/reviews?status=hidden").expect(200);
  assert.equal(hiddenFilter.body.data.length, 1);
  assert.equal(hiddenFilter.body.data[0].id, kitReviewId);
  assert.equal(hiddenFilter.body.summary.total, 2);
  const plannerFilter = await buyerOne.agent
    .get(`/api/v1/buyer/reviews?productId=${planner.id}`)
    .expect(200);
  assert.equal(plannerFilter.body.data.length, 1);
  assert.equal(plannerFilter.body.data[0].id, plannerReviewAgainId);

  const dashAfterReviews = await buyerOne.agent.get("/api/v1/buyer/dashboard").expect(200);
  assert.deepEqual(dashAfterReviews.body.data.reviews, {
    total: 2,
    published: 1,
    hidden: 1,
    removed: 0,
    averageRating: 4.5,
    distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 },
    reviewableProducts: 0,
  });

  // Admins can delete any review; recomputed aggregates and slots refresh.
  const adminDelete = await admin.agent.delete(`/api/v1/reviews/${kitReviewId}`).expect(200);
  assert.deepEqual(adminDelete.body.data, { id: kitReviewId, productId: kit.id });
  const reviewsAfterAdminDelete = await buyerOne.agent.get("/api/v1/buyer/reviews").expect(200);
  assert.equal(reviewsAfterAdminDelete.body.data.length, 1);
  assert.equal(reviewsAfterAdminDelete.body.summary.total, 1);
  assert.equal(reviewsAfterAdminDelete.body.summary.hidden, 0);
  assert.equal(reviewsAfterAdminDelete.body.summary.reviewableProducts, 1);
  const kitPurchaseFinal = reviewsAfterAdminDelete.body.purchasedProducts.find(
    (product) => product.productId === kit.id,
  );
  assert.equal(kitPurchaseFinal.canReview, true);
  assert.equal(kitPurchaseFinal.reviewId, null);
  assert.equal(kitPurchaseFinal.reason, null);

  // Buyers can never review their own products, even after a paid order.
  const authored = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: category.id,
    title: "Authored By Buyer",
    priceMinor: 1500,
  });
  const authoredOrder = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: authored.id }] })
    .expect(201);
  await payExistingOrder(ctx, buyerOne.agent, authoredOrder.body.data);
  await ctx.collections
    .get("products")
    .updateOne(
      { _id: new ObjectId(authored.id) },
      { $set: { sellerId: new ObjectId(buyerOne.user.id) } },
    );

  const ownProductReview = await buyerOne.agent
    .post(`/api/v1/products/${authored.id}/reviews`)
    .send({ rating: 5, title: "My own", body: "Self review attempt." });
  assert.equal(ownProductReview.status, 403);
  assert.equal(ownProductReview.body.error.code, "REVIEW_NOT_ALLOWED");
  assert.equal(
    await ctx.collections.get("reviews").countDocuments({ productId: new ObjectId(authored.id) }),
    0,
  );

  const reviewsWithAuthored = await buyerOne.agent.get("/api/v1/buyer/reviews").expect(200);
  const authoredPurchase = reviewsWithAuthored.body.purchasedProducts.find(
    (product) => product.productId === authored.id,
  );
  assert.equal(authoredPurchase.reason, "own_product");
  assert.equal(authoredPurchase.canReview, false);
  assert.equal(authoredPurchase.reviewId, null);
  assert.equal(reviewsWithAuthored.body.summary.reviewableProducts, 1);

  // Even a pre-existing own-product review cannot be edited by the buyer.
  const now = new Date();
  const seededOwnReview = await ctx.collections.get("reviews").insertOne({
    productId: new ObjectId(authored.id),
    buyerUserId: new ObjectId(buyerOne.user.id),
    orderId: new ObjectId(authoredOrder.body.data.id),
    rating: 4,
    title: "Legacy own review",
    body: "Inserted directly for the update guard test.",
    status: "published",
    moderationReason: null,
    moderatedAt: null,
    editedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  const ownEdit = await buyerOne.agent
    .patch(`/api/v1/reviews/${seededOwnReview.insertedId.toHexString()}`)
    .send({ rating: 5 });
  assert.equal(ownEdit.status, 403);
  assert.equal(ownEdit.body.error.code, "REVIEW_NOT_ALLOWED");
  await admin.agent
    .delete(`/api/v1/reviews/${seededOwnReview.insertedId.toHexString()}`)
    .expect(200);

  // Buyer profile: read canonical account and update only the display name.
  const profile = await buyerOne.agent.get("/api/v1/buyer/profile").expect(200);
  assert.equal(profile.body.data.id, buyerOne.user.id);
  assert.equal(profile.body.data.email, buyerOne.user.email);
  assert.equal(profile.body.data.name, "Bella Buyer");
  assert.equal(profile.body.data.role, "buyer");
  assert.equal(profile.body.data.status, "active");
  assert.ok(profile.body.data.createdAt);
  assert.ok(profile.body.data.updatedAt);
  assert.ok(!JSON.stringify(profile.body).includes("password"));

  const renamed = await buyerOne.agent
    .patch("/api/v1/buyer/profile")
    .send({ name: "  Bella Updated  " })
    .expect(200);
  assert.equal(renamed.body.data.name, "Bella Updated");
  assert.equal(renamed.body.data.email, buyerOne.user.email);
  assert.equal(renamed.body.data.role, "buyer");
  assert.equal(renamed.body.data.status, "active");

  // Unknown fields, role/status/email tampering, and invalid names are rejected
  // and never touch the database.
  const rejectedPayloads = [
    { name: "Tamper", role: "admin" },
    { role: "admin" },
    { status: "suspended" },
    { name: "Tamper", status: "suspended", role: "seller", email: "hacked@example.com" },
    { name: "   " },
    { name: "x".repeat(81) },
    {},
    { name: "Valid", extra: true },
  ];
  for (const payload of rejectedPayloads) {
    const rejected = await buyerOne.agent.patch("/api/v1/buyer/profile").send(payload);
    assert.equal(rejected.status, 422, `expected 422 for ${JSON.stringify(payload)}`);
  }

  const userDoc = await ctx.collections
    .get("users")
    .findOne({ _id: new ObjectId(buyerOne.user.id) });
  assert.equal(userDoc.name, "Bella Updated");
  assert.equal(userDoc.email, buyerOne.user.email);
  assert.equal(userDoc.role, "buyer");
  assert.equal(userDoc.status, "active");
});

test("suspended buyers are blocked from every buyer endpoint", async () => {
  const blocked = await createBuyer(ctx, { name: "Blocked Buyer" });
  await ctx.collections
    .get("users")
    .updateOne({ _id: new ObjectId(blocked.user.id) }, { $set: { status: "suspended" } });

  for (const path of [
    "/api/v1/buyer/dashboard",
    "/api/v1/buyer/profile",
    "/api/v1/buyer/reviews",
  ]) {
    const response = await blocked.agent.get(path);
    assert.equal(response.status, 403);
    assert.equal(response.body.error.code, "ACCOUNT_SUSPENDED");
  }

  const renameAttempt = await blocked.agent
    .patch("/api/v1/buyer/profile")
    .send({ name: "Should Not Apply" });
  assert.equal(renameAttempt.status, 403);
  assert.equal(renameAttempt.body.error.code, "ACCOUNT_SUSPENDED");

  const doc = await ctx.collections.get("users").findOne({ _id: new ObjectId(blocked.user.id) });
  assert.equal(doc.name, "Blocked Buyer");
  assert.equal(doc.status, "suspended");
});
