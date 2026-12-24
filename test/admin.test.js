import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ObjectId } from "mongodb";
import {
  DEFAULT_PASSWORD,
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
  signIn,
  uploadFile,
  uploadImage,
} from "./helpers.js";

const ctx = await createTestContext();

after(async () => {
  await ctx.teardown();
});

const admin = await createAdmin(ctx);
const secondAdmin = await createAdmin(ctx);
const category = await createCategory(admin.agent, {
  name: "Admin Templates",
  slug: "admin-templates",
});
const seller = await createApprovedSeller(ctx, admin.agent, {
  name: "Sana Seller",
  storeName: "Sana Paper Studio",
});
const buyer = await createBuyer(ctx, { name: "Bea Buyer" });

// Shared fixtures populated across the sequential tests below.
let blockProduct = null;
let moneyProduct = null;
let paidOrder = null;

function binaryParser(res, callback) {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function sum(values) {
  return values.reduce((total, value) => total + Number(value ?? 0), 0);
}

function assertNoStorageKeys(value, label = "response") {
  const text = JSON.stringify(value);
  assert.ok(!text.includes("storageKey"), `${label} leaked a private storage key`);
  assert.ok(!text.includes("providers/"), `${label} leaked a provider secret path`);
}

function countBy(docs, selector) {
  const counts = {};
  for (const doc of docs) {
    const key = typeof selector === "function" ? selector(doc) : doc[selector];
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function newestFirst(docs) {
  return [...docs].sort((left, right) => {
    const diff = new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime();
    if (diff !== 0) {
      return diff;
    }
    return String(right._id).localeCompare(String(left._id));
  });
}

function monthKey(date) {
  const value = new Date(date);
  return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, "0")}`;
}

function expectedPaymentSummary(payments) {
  const statuses = ["pending", "processing", "succeeded", "failed", "expired"];
  const byStatus = Object.fromEntries(statuses.map((status) => [status, 0]));
  const byStatusAmountMinor = Object.fromEntries(statuses.map((status) => [status, 0]));
  const providerMap = new Map();

  for (const payment of payments) {
    byStatus[payment.status] = (byStatus[payment.status] ?? 0) + 1;
    byStatusAmountMinor[payment.status] =
      (byStatusAmountMinor[payment.status] ?? 0) + Number(payment.amountMinor);

    const provider = payment.provider ?? "unknown";
    const entry = providerMap.get(provider) ?? {
      provider,
      count: 0,
      amountMinor: 0,
      succeededCount: 0,
      succeededAmountMinor: 0,
      pendingCount: 0,
      pendingAmountMinor: 0,
      failedCount: 0,
      expiredCount: 0,
    };
    entry.count += 1;
    entry.amountMinor += Number(payment.amountMinor);
    if (payment.status === "succeeded") {
      entry.succeededCount += 1;
      entry.succeededAmountMinor += Number(payment.amountMinor);
    } else if (payment.status === "pending" || payment.status === "processing") {
      entry.pendingCount += 1;
      entry.pendingAmountMinor += Number(payment.amountMinor);
    } else if (payment.status === "failed") {
      entry.failedCount += 1;
    } else if (payment.status === "expired") {
      entry.expiredCount += 1;
    }
    providerMap.set(provider, entry);
  }

  return {
    total: payments.length,
    byStatus,
    byStatusAmountMinor,
    succeededAmountMinor: byStatusAmountMinor.succeeded ?? 0,
    pendingAmountMinor: (byStatusAmountMinor.pending ?? 0) + (byStatusAmountMinor.processing ?? 0),
    failedCount: byStatus.failed ?? 0,
    expiredCount: byStatus.expired ?? 0,
    byProvider: [...providerMap.values()].sort(
      (left, right) => right.count - left.count || left.provider.localeCompare(right.provider),
    ),
  };
}

function regexEscape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function orderBody(productIds) {
  return { items: productIds.map((productId) => ({ productId })) };
}

async function placeOrder(agent, productIds) {
  const response = await agent.post("/api/v1/orders").send(orderBody(productIds)).expect(201);
  return response.body.data;
}

test("admin routes require an active admin and expose no payment mutation endpoint", async () => {
  const anonymous = freshAgent(ctx.app);
  const fakeId = new ObjectId().toString();

  await anonymous.get("/api/v1/admin/dashboard").expect(401);
  await anonymous.get("/api/v1/admin/payments").expect(401);
  await buyer.agent.get("/api/v1/admin/dashboard").expect(403);
  await seller.agent.get("/api/v1/admin/dashboard").expect(403);
  await buyer.agent.get("/api/v1/admin/payments").expect(403);
  await seller.agent.get("/api/v1/admin/payments").expect(403);

  const dashboard = await admin.agent.get("/api/v1/admin/dashboard").expect(200);
  assert.equal(dashboard.body.data.currency, "USD");
  await secondAdmin.agent.get("/api/v1/admin/payments?limit=5").expect(200);

  // Non-admins are rejected from the existing admin-only endpoints too.
  await buyer.agent.get("/api/v1/users").expect(403);
  await seller.agent.get("/api/v1/users").expect(403);
  await buyer.agent
    .post(`/api/v1/seller-applications/${fakeId}/review`)
    .send({ decision: "approve" })
    .expect(403);
  await buyer.agent
    .post(`/api/v1/products/${fakeId}/review`)
    .send({ decision: "approve", revision: 1 })
    .expect(403);
  await seller.agent
    .post(`/api/v1/products/${fakeId}/review`)
    .send({ decision: "approve", revision: 1 })
    .expect(403);
  await buyer.agent
    .patch(`/api/v1/products/${fakeId}/featured`)
    .send({ featured: true })
    .expect(403);
  await buyer.agent.post(`/api/v1/orders/${fakeId}/settle`).expect(404);
  await seller.agent.get("/api/v1/reviews").expect(403);

  // Payment monitoring is read-only: there is no admin mutation route at all.
  const mutationAttempts = [
    admin.agent.post("/api/v1/admin/payments").send({ status: "succeeded" }),
    admin.agent.patch(`/api/v1/admin/payments/${fakeId}`).send({ status: "succeeded" }),
    admin.agent.put(`/api/v1/admin/payments/${fakeId}`).send({ status: "succeeded" }),
    admin.agent.delete(`/api/v1/admin/payments/${fakeId}`),
    admin.agent.post(`/api/v1/admin/payments/${fakeId}/mark-paid`).send({}),
  ];
  for (const attempt of mutationAttempts) {
    const response = await attempt;
    assert.equal(response.status, 404, JSON.stringify(response.body));
    assert.equal(response.body.error.code, "NOT_FOUND");
  }
});

test("admin blocking revokes sessions, stops buyer and seller activity, and unblocking restores access", async () => {
  blockProduct = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: category.id,
    title: "Blockable Templates",
    slug: "blockable-templates",
    priceMinor: 1800,
  });

  const victim = await createBuyer(ctx, { name: "Vera Victim" });
  const victimOrder = await placeOrder(victim.agent, [blockProduct.id]);
  await payExistingOrder(ctx, victim.agent, victimOrder);
  const victimReview = await victim.agent
    .post(`/api/v1/products/${blockProduct.id}/reviews`)
    .send({ rating: 4, title: "Good pack", body: "Exactly what the listing promised." })
    .expect(201);
  assert.equal(victimReview.body.data.status, "published");
  await victim.agent.get("/api/v1/buyer/dashboard").expect(200);

  // Validation and escalation rules.
  const missingReason = await admin.agent
    .patch(`/api/v1/users/${victim.user.id}`)
    .send({ status: "suspended" });
  assert.equal(missingReason.status, 422);
  assert.equal(missingReason.body.error.code, "VALIDATION_ERROR");

  const shortReason = await admin.agent
    .patch(`/api/v1/users/${victim.user.id}`)
    .send({ status: "suspended", suspensionReason: "no" });
  assert.equal(shortReason.status, 422);

  const grantAdmin = await admin.agent
    .patch(`/api/v1/users/${victim.user.id}`)
    .send({ role: "admin" });
  assert.equal(grantAdmin.status, 403);
  assert.equal(grantAdmin.body.error.code, "ROLE_NOT_ALLOWED");

  const selfSuspend = await admin.agent
    .patch(`/api/v1/users/${admin.user.id}`)
    .send({ status: "suspended", suspensionReason: "Should never work" });
  assert.equal(selfSuspend.status, 403);
  assert.equal(selfSuspend.body.error.code, "SELF_MODIFICATION_FORBIDDEN");

  // Suspend the buyer: sessions are revoked and sign-in is blocked.
  const suspended = await admin.agent
    .patch(`/api/v1/users/${victim.user.id}`)
    .send({ status: "suspended", suspensionReason: "Repeated policy violations" })
    .expect(200);
  assert.equal(suspended.body.data.status, "suspended");
  assert.equal(suspended.body.data.suspensionReason, "Repeated policy violations");
  assert.ok(suspended.body.data.suspendedAt);

  const remainingSessions = await ctx.collections
    .get("sessions")
    .countDocuments({ userId: new ObjectId(victim.user.id) });
  assert.equal(remainingSessions, 0);

  await victim.agent.get("/api/v1/buyer/dashboard").expect(401);
  await victim.agent.get("/api/v1/buyer/profile").expect(401);
  await victim.agent.patch("/api/v1/buyer/profile").send({ name: "Sneaky" }).expect(401);
  await victim.agent.get("/api/v1/buyer/reviews").expect(401);
  await victim.agent.get("/api/v1/orders").expect(401);
  await victim.agent
    .post("/api/v1/orders")
    .send(orderBody([blockProduct.id]))
    .expect(401);
  await victim.agent
    .post(`/api/v1/products/${blockProduct.id}/reviews`)
    .send({ rating: 5, title: "Blocked", body: "This should not be accepted." })
    .expect(401);

  const blockedSignIn = await signIn(ctx.app, {
    email: victim.user.email,
    password: victim.password,
  });
  assert.ok(
    [401, 403].includes(blockedSignIn.response.status),
    `unexpected blocked sign-in status ${blockedSignIn.response.status}`,
  );

  const suspendedList = await admin.agent
    .get(`/api/v1/users?status=suspended&q=${encodeURIComponent(victim.user.email)}`)
    .expect(200);
  assert.ok(suspendedList.body.data.some((user) => user.id === victim.user.id));
  assert.equal(
    suspendedList.body.data.find((user) => user.id === victim.user.id).suspensionReason,
    "Repeated policy violations",
  );

  // A suspended account is rejected by the API even if a session still exists.
  const direct = await createBuyer(ctx, { name: "Dana Direct" });
  await ctx.collections
    .get("users")
    .updateOne({ _id: new ObjectId(direct.user.id) }, { $set: { status: "suspended" } });
  for (const response of [
    await direct.agent.get("/api/v1/buyer/dashboard"),
    await direct.agent.get("/api/v1/buyer/profile"),
    await direct.agent.patch("/api/v1/buyer/profile").send({ name: "Direct Sneak" }),
    await direct.agent.get("/api/v1/buyer/reviews"),
    await direct.agent.get("/api/v1/orders"),
    await direct.agent.post("/api/v1/orders").send(orderBody([blockProduct.id])),
    await direct.agent
      .post(`/api/v1/products/${blockProduct.id}/reviews`)
      .send({ rating: 1, title: "Nope", body: "Suspended buyers cannot review." }),
  ]) {
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(response.body.error.code, "ACCOUNT_SUSPENDED");
  }

  // Unblocking restores sign-in and buyer tools, while old sessions stay dead.
  const reactivated = await admin.agent
    .patch(`/api/v1/users/${victim.user.id}`)
    .send({ status: "active" })
    .expect(200);
  assert.equal(reactivated.body.data.status, "active");
  assert.equal(reactivated.body.data.suspensionReason, null);
  assert.equal(reactivated.body.data.suspendedAt, null);
  await victim.agent.get("/api/v1/buyer/dashboard").expect(401);

  const freshVictim = await signIn(ctx.app, {
    email: victim.user.email,
    password: victim.password,
  });
  assert.equal(freshVictim.response.status, 200);
  await freshVictim.agent.get("/api/v1/buyer/dashboard").expect(200);
  const profileUpdate = await freshVictim.agent
    .patch("/api/v1/buyer/profile")
    .send({ name: "Vera Restored" })
    .expect(200);
  assert.equal(profileUpdate.body.data.name, "Vera Restored");
  const restoredOrder = await freshVictim.agent
    .post("/api/v1/orders")
    .send(orderBody([blockProduct.id]))
    .expect(201);
  assert.equal(restoredOrder.body.data.status, "pending_payment");

  // Suspending a seller blocks sign-in and seller tools; unblocking restores them.
  const tempSeller = await createApprovedSeller(ctx, admin.agent, {
    name: "Sami Seller",
    storeName: "Sami Studio",
  });
  await createDraftProduct(tempSeller.agent, {
    categoryId: category.id,
    title: "Seller Before Block",
    slug: "seller-before-block",
    priceMinor: 900,
  });

  await admin.agent
    .patch(`/api/v1/users/${tempSeller.user.id}`)
    .send({ status: "suspended", suspensionReason: "Store under investigation" })
    .expect(200);
  await tempSeller.agent.get("/api/v1/seller/dashboard").expect(401);
  await tempSeller.agent
    .post("/api/v1/products")
    .send({
      categoryId: category.id,
      title: "Blocked seller listing",
      summary: "This listing should never be created by a suspended seller.",
      description:
        "A suspended seller cannot create products until an administrator restores the account.",
      priceMinor: 1500,
      licenseType: "personal",
    })
    .expect(401);
  const blockedSellerSignIn = await signIn(ctx.app, {
    email: tempSeller.user.email,
    password: DEFAULT_PASSWORD,
  });
  assert.ok([401, 403].includes(blockedSellerSignIn.response.status));

  await admin.agent
    .patch(`/api/v1/users/${tempSeller.user.id}`)
    .send({ status: "active" })
    .expect(200);
  const restoredSeller = await signIn(ctx.app, {
    email: tempSeller.user.email,
    password: DEFAULT_PASSWORD,
  });
  assert.equal(restoredSeller.response.status, 200);
  await restoredSeller.agent.get("/api/v1/seller/dashboard").expect(200);
  await createDraftProduct(restoredSeller.agent, {
    categoryId: category.id,
    title: "Seller After Unblock",
    slug: "seller-after-unblock",
    priceMinor: 950,
  });
});

test("admin reviews seller applications with required rejection reasons and promotes approved applicants", async () => {
  const applicant = await createPendingSeller(ctx, {
    name: "Rita Rejected",
    storeName: "Applicant Feedback Store",
    description: "Initial store description.",
  });
  const applicationId = applicant.application.id;

  const anonymous = freshAgent(ctx.app);
  await anonymous.get("/api/v1/seller-applications").expect(401);
  await buyer.agent.get("/api/v1/seller-applications").expect(403);
  await seller.agent.get("/api/v1/seller-applications").expect(403);

  const pendingList = await admin.agent
    .get("/api/v1/seller-applications?status=pending&limit=50")
    .expect(200);
  assert.ok(pendingList.body.data.some((application) => application.id === applicationId));

  await applicant.agent
    .post("/api/v1/products")
    .send({
      categoryId: category.id,
      title: "Too early listing",
      summary: "Buyers cannot sell before an application is approved.",
      description:
        "This product creation must be rejected until the seller application has been approved.",
      priceMinor: 1000,
      licenseType: "personal",
    })
    .expect(403);

  const noReason = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "reject" });
  assert.equal(noReason.status, 422);
  assert.equal(noReason.body.error.code, "VALIDATION_ERROR");

  const shortReason = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "reject", reason: "no" });
  assert.equal(shortReason.status, 422);

  const rejected = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({
      decision: "reject",
      reason: "Describe the digital products you plan to sell and how you deliver them.",
    })
    .expect(200);
  assert.equal(rejected.body.data.status, "rejected");
  assert.equal(
    rejected.body.data.rejectionReason,
    "Describe the digital products you plan to sell and how you deliver them.",
  );
  assert.ok(rejected.body.data.reviewedAt);

  const ownRejected = await applicant.agent.get("/api/v1/seller-applications/mine").expect(200);
  assert.equal(ownRejected.body.data.status, "rejected");
  assert.equal(ownRejected.body.data.rejectionReason, rejected.body.data.rejectionReason);
  assert.equal((await applicant.agent.get("/api/v1/me").expect(200)).body.data.role, "buyer");

  const reviewTwice = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "approve" });
  assert.equal(reviewTwice.status, 409);
  assert.equal(reviewTwice.body.error.code, "APPLICATION_STATE_CONFLICT");

  // The applicant revises and resubmits, which returns the application to pending.
  const resubmitted = await applicant.agent
    .patch(`/api/v1/seller-applications/${applicationId}`)
    .send({ description: "I sell printable planners and deliver PDF files after purchase." })
    .expect(200);
  assert.equal(resubmitted.body.data.status, "pending");
  assert.equal(resubmitted.body.data.rejectionReason, null);

  const approved = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "approve" })
    .expect(200);
  assert.equal(approved.body.data.status, "approved");
  assert.equal(approved.body.data.rejectionReason, null);

  assert.equal((await applicant.agent.get("/api/v1/me").expect(200)).body.data.role, "seller");
  await applicant.agent.get("/api/v1/seller/dashboard").expect(200);
  await createDraftProduct(applicant.agent, {
    categoryId: category.id,
    title: "First Planner Pack",
    slug: "first-planner-pack",
    priceMinor: 1200,
  });

  const reviewAgain = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "approve" });
  assert.equal(reviewAgain.status, 409);
  assert.equal(reviewAgain.body.error.code, "APPLICATION_STATE_CONFLICT");

  const missing = await admin.agent
    .post(`/api/v1/seller-applications/${new ObjectId()}/review`)
    .send({ decision: "approve" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "APPLICATION_NOT_FOUND");
});

test("admin moderates products with revision checks, reasons, feature toggles, archiving, and guarded deletion", async () => {
  const anonymous = freshAgent(ctx.app);
  const draft = await createDraftProduct(seller.agent, {
    categoryId: category.id,
    title: "Review Lifecycle Kit",
    slug: "review-lifecycle-kit",
    priceMinor: 4200,
  });
  await uploadImage(seller.agent, draft.id).expect(201);
  await uploadFile(seller.agent, draft.id).expect(201);
  const submitted = await seller.agent.post(`/api/v1/products/${draft.id}/submit`).expect(200);
  assert.equal(submitted.body.data.status, "pending_review");

  const reviewBody = {
    decision: "approve",
    revision: submitted.body.data.revision,
  };
  await anonymous.post(`/api/v1/products/${draft.id}/review`).send(reviewBody).expect(401);
  await buyer.agent.post(`/api/v1/products/${draft.id}/review`).send(reviewBody).expect(403);
  await seller.agent.post(`/api/v1/products/${draft.id}/review`).send(reviewBody).expect(403);

  const noReason = await admin.agent
    .post(`/api/v1/products/${draft.id}/review`)
    .send({ decision: "reject", revision: submitted.body.data.revision });
  assert.equal(noReason.status, 422);
  assert.equal(noReason.body.error.code, "VALIDATION_ERROR");

  const shortReason = await admin.agent
    .post(`/api/v1/products/${draft.id}/review`)
    .send({ decision: "reject", revision: submitted.body.data.revision, reason: "no" });
  assert.equal(shortReason.status, 422);

  const rejectionReason = "Expand the description and show the file contents in the preview.";
  const rejected = await admin.agent
    .post(`/api/v1/products/${draft.id}/review`)
    .send({ decision: "reject", revision: submitted.body.data.revision, reason: rejectionReason })
    .expect(200);
  assert.equal(rejected.body.data.status, "rejected");
  assert.equal(rejected.body.data.moderationReason, rejectionReason);
  assert.equal(rejected.body.data.featured, false);

  await anonymous.get("/api/v1/products/review-lifecycle-kit").expect(404);
  const managedRejected = await seller.agent
    .get("/api/v1/products/manage?status=rejected&q=review-lifecycle-kit")
    .expect(200);
  assert.equal(managedRejected.body.data[0].moderationReason, rejectionReason);

  const revised = await seller.agent
    .patch(`/api/v1/products/${draft.id}`)
    .send({ title: "Review Lifecycle Kit Revised" })
    .expect(200);
  const resubmitted = await seller.agent.post(`/api/v1/products/${draft.id}/submit`).expect(200);
  assert.equal(resubmitted.body.data.status, "pending_review");
  assert.equal(resubmitted.body.data.revision, revised.body.data.revision);

  const staleRevision = await admin.agent.post(`/api/v1/products/${draft.id}/review`).send({
    decision: "approve",
    revision: resubmitted.body.data.revision + 1,
    featured: true,
  });
  assert.equal(staleRevision.status, 409);
  assert.equal(staleRevision.body.error.code, "PRODUCT_REVISION_CONFLICT");

  const approved = await admin.agent
    .post(`/api/v1/products/${draft.id}/review`)
    .send({ decision: "approve", revision: resubmitted.body.data.revision, featured: true })
    .expect(200);
  assert.equal(approved.body.data.status, "approved");
  assert.equal(approved.body.data.featured, true);
  assert.ok(approved.body.data.reviewedAt);

  const publicProduct = await anonymous.get("/api/v1/products/review-lifecycle-kit").expect(200);
  assert.equal(publicProduct.body.data.featured, true);
  assert.equal(publicProduct.body.data.title, "Review Lifecycle Kit Revised");
  const featuredList = await anonymous.get("/api/v1/products?featured=true&limit=50").expect(200);
  assert.ok(featuredList.body.data.some((product) => product.id === draft.id));

  await seller.agent
    .patch(`/api/v1/products/${draft.id}/featured`)
    .send({ featured: false })
    .expect(403);
  await buyer.agent
    .patch(`/api/v1/products/${draft.id}/featured`)
    .send({ featured: false })
    .expect(403);
  const unfeatured = await admin.agent
    .patch(`/api/v1/products/${draft.id}/featured`)
    .send({ featured: false })
    .expect(200);
  assert.equal(unfeatured.body.data.featured, false);
  const refeatured = await admin.agent
    .patch(`/api/v1/products/${draft.id}/featured`)
    .send({ featured: true })
    .expect(200);
  assert.equal(refeatured.body.data.featured, true);

  const reviewLiveAgain = await admin.agent
    .post(`/api/v1/products/${draft.id}/review`)
    .send({ decision: "approve", revision: resubmitted.body.data.revision });
  assert.equal(reviewLiveAgain.status, 409);
  assert.equal(reviewLiveAgain.body.error.code, "PRODUCT_STATE_CONFLICT");

  const archived = await admin.agent.post(`/api/v1/products/${draft.id}/archive`).expect(200);
  assert.equal(archived.body.data.status, "archived");
  assert.equal(archived.body.data.featured, false);
  assert.ok(archived.body.data.archivedAt);
  await anonymous.get("/api/v1/products/review-lifecycle-kit").expect(404);
  const editArchived = await seller.agent
    .patch(`/api/v1/products/${draft.id}`)
    .send({ title: "Should Not Save" });
  assert.equal(editArchived.status, 409);
  assert.equal(editArchived.body.error.code, "PRODUCT_ARCHIVED");
  const archiveAgain = await admin.agent.post(`/api/v1/products/${draft.id}/archive`);
  assert.equal(archiveAgain.status, 409);
  assert.equal(archiveAgain.body.error.code, "PRODUCT_STATE_CONFLICT");

  const deleteArchived = await admin.agent.delete(`/api/v1/products/${draft.id}`);
  assert.equal(deleteArchived.status, 409);
  assert.equal(deleteArchived.body.error.code, "PRODUCT_NOT_DELETABLE");

  const deleteApproved = await admin.agent.delete(`/api/v1/products/${blockProduct.id}`);
  assert.equal(deleteApproved.status, 409);
  assert.equal(deleteApproved.body.error.code, "PRODUCT_NOT_DELETABLE");

  // Draft with stored media: admin deletion removes the product, media rows and blobs.
  const draftToDelete = await createDraftProduct(seller.agent, {
    categoryId: category.id,
    title: "Draft To Delete",
    slug: "draft-to-delete",
    priceMinor: 700,
  });
  const withImage = await uploadImage(seller.agent, draftToDelete.id).expect(201);
  await uploadFile(seller.agent, draftToDelete.id).expect(201);
  const imageId = withImage.body.data.images[0].id;
  const deleted = await admin.agent.delete(`/api/v1/products/${draftToDelete.id}`).expect(200);
  assert.deepEqual(deleted.body.data, { id: draftToDelete.id, deleted: true });
  const productAfterDelete = await ctx.collections
    .get("products")
    .findOne({ _id: new ObjectId(draftToDelete.id) });
  assert.equal(productAfterDelete, null);
  assert.equal(
    await ctx.collections
      .get("productImages")
      .countDocuments({ productId: new ObjectId(draftToDelete.id) }),
    0,
  );
  assert.equal(
    await ctx.collections
      .get("productFiles")
      .countDocuments({ productId: new ObjectId(draftToDelete.id) }),
    0,
  );
  await anonymous.get(`/api/v1/media/images/${imageId}`).expect(404);

  // Rejected product without orders can also be deleted by an admin.
  const rejectedToDelete = await createDraftProduct(seller.agent, {
    categoryId: category.id,
    title: "Rejected To Delete",
    slug: "rejected-to-delete",
    priceMinor: 800,
  });
  await uploadImage(seller.agent, rejectedToDelete.id).expect(201);
  await uploadFile(seller.agent, rejectedToDelete.id).expect(201);
  await seller.agent.post(`/api/v1/products/${rejectedToDelete.id}/submit`).expect(200);
  const rejectedAgain = await admin.agent
    .post(`/api/v1/products/${rejectedToDelete.id}/review`)
    .send({
      decision: "reject",
      revision: rejectedToDelete.revision,
      reason: "Not a fit for the catalog.",
    })
    .expect(200);
  assert.equal(rejectedAgain.body.data.status, "rejected");
  await admin.agent.delete(`/api/v1/products/${rejectedToDelete.id}`).expect(200);

  // A draft/rejected product referenced by any order is protected from deletion.
  const orderedProduct = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: category.id,
    title: "Ordered Then Rejected",
    slug: "ordered-then-rejected",
    priceMinor: 1100,
  });
  await placeOrder(buyer.agent, [orderedProduct.id]);
  await ctx.collections
    .get("products")
    .updateOne(
      { _id: new ObjectId(orderedProduct.id) },
      { $set: { status: "rejected", moderationReason: "Simulated later state" } },
    );
  const protectedDelete = await admin.agent.delete(`/api/v1/products/${orderedProduct.id}`);
  assert.equal(protectedDelete.status, 409);
  assert.equal(protectedDelete.body.error.code, "PRODUCT_HAS_ORDERS");
  assert.ok(
    await ctx.collections.get("products").findOne({ _id: new ObjectId(orderedProduct.id) }),
  );

  const missingDelete = await admin.agent.delete(`/api/v1/products/${new ObjectId()}`);
  assert.equal(missingDelete.status, 404);
  assert.equal(missingDelete.body.error.code, "PRODUCT_NOT_FOUND");

  // Keep the shared block product live for later reporting tests.
  assert.equal(
    (await ctx.collections.get("products").findOne({ _id: new ObjectId(blockProduct.id) })).status,
    "approved",
  );
});

test("SSLCommerz checkout requires ownership, verifies callbacks, supports retries, and stays read-only for admins", async () => {
  moneyProduct = await createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: category.id,
    title: "Ledger Math Templates",
    slug: "ledger-math-templates",
    priceMinor: 3000,
  });

  paidOrder = await placeOrder(buyer.agent, [moneyProduct.id, blockProduct.id]);
  assert.equal(paidOrder.status, "pending_payment");
  assert.equal(paidOrder.totalMinor, 4800);
  assert.equal(paidOrder.items.length, 2);
  assert.deepEqual(
    paidOrder.items.map((item) => [item.commissionMinor, item.sellerEarningsMinor]),
    [
      [300, 2700],
      [180, 1620],
    ],
  );
  assert.equal(paidOrder.payment.status, "pending");
  assert.equal(paidOrder.payment.provider, "sslcommerz");
  assert.equal(paidOrder.payment.amountMinor, 4800);

  const adminPending = await admin.agent
    .get("/api/v1/orders?status=pending_payment&limit=50")
    .expect(200);
  assert.ok(adminPending.body.data.some((order) => order.id === paidOrder.id));
  const buyerOrders = await buyer.agent.get("/api/v1/orders?limit=50").expect(200);
  assert.ok(buyerOrders.body.data.every((order) => order.buyerUserId === buyer.user.id));
  assert.ok(buyerOrders.body.data.some((order) => order.id === paidOrder.id));

  const orders = ctx.collections.get("orders");
  const payments = ctx.collections.get("payments");
  const attempts = ctx.collections.get("paymentAttempts");
  const entitlements = ctx.collections.get("entitlements");

  // The removed admin settlement route is gone; admins cannot start payments either.
  await admin.agent.post(`/api/v1/orders/${paidOrder.id}/settle`).expect(404);
  await admin.agent.post(`/api/v1/orders/${paidOrder.id}/pay`).expect(403);
  await seller.agent.post(`/api/v1/orders/${paidOrder.id}/pay`).expect(403);
  await freshAgent(ctx.app).post(`/api/v1/orders/${paidOrder.id}/pay`).expect(401);

  const otherBuyer = await createBuyer(ctx, { name: "Owen Other" });
  const foreignPay = await otherBuyer.agent.post(`/api/v1/orders/${paidOrder.id}/pay`);
  assert.equal(foreignPay.status, 403);
  assert.equal(foreignPay.body.error.code, "FORBIDDEN");
  await otherBuyer.agent.get(`/api/v1/orders/${paidOrder.id}`).expect(403);

  // Hosted session creation is server-priced and idempotent while processing.
  const initiated = await buyer.agent.post(`/api/v1/orders/${paidOrder.id}/pay`).expect(200);
  const session = initiated.body.data;
  assert.equal(session.provider, "sslcommerz");
  assert.equal(session.amountMinor, 4800);
  assert.equal(session.currency, "USD");
  assert.equal(session.paymentStatus, "processing");
  assert.equal(session.reused, false);
  assert.ok(session.gatewayUrl.startsWith(ctx.gateway.baseUrl));
  const initiateCall = ctx.gateway.calls.initiate.find((call) => call.tranId === session.tranId);
  assert.ok(initiateCall);
  assert.equal(initiateCall.params.total_amount, "48.00");
  assert.equal(initiateCall.params.store_id, "test-store");
  assert.equal(
    initiateCall.params.success_url,
    "http://localhost:4000/api/v1/payments/sslcommerz/callback/success",
  );

  const reused = await buyer.agent.post(`/api/v1/orders/${paidOrder.id}/pay`).expect(200);
  assert.equal(reused.body.data.tranId, session.tranId);
  assert.equal(reused.body.data.reused, true);
  assert.equal(
    ctx.gateway.calls.initiate.filter((call) => call.tranId === session.tranId).length,
    1,
  );

  // A forged/unverified success callback never settles the order.
  const forged = await freshAgent(ctx.app)
    .post("/api/v1/payments/sslcommerz/callback/success")
    .type("form")
    .send({ tran_id: session.tranId, val_id: "val_forged", status: "VALID" })
    .expect(303);
  assert.match(forged.headers.location, /\/checkout\/failed\?/);
  assert.equal(
    (await orders.findOne({ _id: new ObjectId(paidOrder.id) })).status,
    "pending_payment",
  );
  assert.equal((await payments.findOne({ orderId: new ObjectId(paidOrder.id) })).status, "failed");
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(paidOrder.id) }), 0);
  const forgedAttempt = await attempts.findOne({ tranId: session.tranId });
  assert.equal(forgedAttempt.status, "failed");
  assert.equal(forgedAttempt.verificationResult, "invalid");
  assert.equal(forgedAttempt.failureCode, "invalid_status");

  // Retry after a failed attempt creates a new session; a gateway amount mismatch is rejected.
  const retry = await buyer.agent.post(`/api/v1/orders/${paidOrder.id}/pay`).expect(200);
  const retrySession = retry.body.data;
  assert.notEqual(retrySession.tranId, session.tranId);
  const wrongAmount = ctx.gateway.approve({ tranId: retrySession.tranId, amountMinor: 4700 });
  const mismatch = await freshAgent(ctx.app)
    .post("/api/v1/payments/sslcommerz/callback/success")
    .type("form")
    .send({ tran_id: retrySession.tranId, val_id: wrongAmount.val_id, status: "VALID" })
    .expect(303);
  assert.match(mismatch.headers.location, /reason=amount_mismatch/);
  assert.equal(
    (await attempts.findOne({ tranId: retrySession.tranId })).failureCode,
    "amount_mismatch",
  );
  assert.equal(
    (await orders.findOne({ _id: new ObjectId(paidOrder.id) })).status,
    "pending_payment",
  );

  // A verified success callback settles exactly once and grants entitlements.
  const finalSessionRes = await buyer.agent.post(`/api/v1/orders/${paidOrder.id}/pay`).expect(200);
  const finalSession = finalSessionRes.body.data;
  const approval = ctx.gateway.approve({ tranId: finalSession.tranId, amountMinor: 4800 });
  const success = await freshAgent(ctx.app)
    .post("/api/v1/payments/sslcommerz/callback/success")
    .type("form")
    .send({ tran_id: finalSession.tranId, val_id: approval.val_id, status: "VALID" })
    .expect(303);
  assert.equal(
    success.headers.location,
    `http://localhost:3000/checkout/success?orderId=${paidOrder.id}`,
  );

  const settled = await buyer.agent.get(`/api/v1/orders/${paidOrder.id}`).expect(200);
  assert.equal(settled.body.data.status, "paid");
  assert.ok(settled.body.data.paidAt);
  assert.equal(settled.body.data.payment.status, "succeeded");
  assert.ok(settled.body.data.payment.paidAt);
  assert.equal(sum(settled.body.data.items.map((item) => item.commissionMinor)), 480);
  assert.equal(sum(settled.body.data.items.map((item) => item.sellerEarningsMinor)), 4320);
  assert.equal(
    (await ctx.collections.get("products").findOne({ _id: new ObjectId(moneyProduct.id) }))
      .totalSales,
    1,
  );
  assert.equal(
    await entitlements.countDocuments({
      orderId: new ObjectId(paidOrder.id),
      status: "active",
    }),
    2,
  );
  assert.equal((await attempts.findOne({ tranId: finalSession.tranId })).status, "succeeded");

  // Replaying the success callback or IPN is idempotent: no double sales or entitlements.
  const replay = await freshAgent(ctx.app)
    .post("/api/v1/payments/sslcommerz/callback/success")
    .type("form")
    .send({ tran_id: finalSession.tranId, val_id: approval.val_id, status: "VALID" })
    .expect(303);
  assert.match(replay.headers.location, /\/checkout\/success\?orderId=/);
  const ipnReplay = await freshAgent(ctx.app)
    .post("/api/v1/payments/sslcommerz/ipn")
    .type("form")
    .send({ tran_id: finalSession.tranId, val_id: approval.val_id, status: "VALID" })
    .expect(200);
  assert.deepEqual(ipnReplay.body, { received: true });
  assert.equal(
    (await ctx.collections.get("products").findOne({ _id: new ObjectId(moneyProduct.id) }))
      .totalSales,
    1,
  );
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(paidOrder.id) }), 2);
  const payAgain = await buyer.agent.post(`/api/v1/orders/${paidOrder.id}/pay`);
  assert.equal(payAgain.status, 409);
  assert.equal(payAgain.body.error.code, "ORDER_STATE_CONFLICT");

  // Gateway fail/cancel callbacks return the order to retryable pending_payment.
  const failedOrder = await placeOrder(buyer.agent, [moneyProduct.id]);
  const failSession = (await buyer.agent.post(`/api/v1/orders/${failedOrder.id}/pay`).expect(200))
    .body.data;
  const failCallback = await freshAgent(ctx.app)
    .post("/api/v1/payments/sslcommerz/callback/fail")
    .type("form")
    .send({ tran_id: failSession.tranId, status: "FAILED" })
    .expect(303);
  assert.match(failCallback.headers.location, /\/checkout\/failed\?/);
  assert.equal(
    (await payments.findOne({ orderId: new ObjectId(failedOrder.id) })).status,
    "failed",
  );
  assert.equal(
    (await orders.findOne({ _id: new ObjectId(failedOrder.id) })).status,
    "pending_payment",
  );

  const cancelOrder = await placeOrder(buyer.agent, [moneyProduct.id]);
  const cancelSession = (await buyer.agent.post(`/api/v1/orders/${cancelOrder.id}/pay`).expect(200))
    .body.data;
  const cancelCallback = await freshAgent(ctx.app)
    .post("/api/v1/payments/sslcommerz/callback/cancel")
    .type("form")
    .send({ tran_id: cancelSession.tranId, status: "CANCELLED" })
    .expect(303);
  assert.match(cancelCallback.headers.location, /\/checkout\/cancelled\?/);
  assert.equal((await attempts.findOne({ tranId: cancelSession.tranId })).status, "cancelled");
  assert.equal(
    (await orders.findOne({ _id: new ObjectId(cancelOrder.id) })).status,
    "pending_payment",
  );

  // Buyers can cancel an unpaid order; its pending payment expires and cannot be paid.
  const cancelledOrder = await placeOrder(buyer.agent, [moneyProduct.id]);
  const cancelled = await buyer.agent
    .post(`/api/v1/orders/${cancelledOrder.id}/cancel`)
    .expect(200);
  assert.equal(cancelled.body.data.status, "cancelled");
  assert.equal(cancelled.body.data.payment.status, "expired");
  const payCancelled = await buyer.agent.post(`/api/v1/orders/${cancelledOrder.id}/pay`);
  assert.equal(payCancelled.status, 409);
  assert.equal(payCancelled.body.error.code, "ORDER_STATE_CONFLICT");

  // A processing payment cannot be cancelled; processing alone never grants access.
  const processingOrder = await placeOrder(buyer.agent, [moneyProduct.id]);
  await buyer.agent.post(`/api/v1/orders/${processingOrder.id}/pay`).expect(200);
  const cancelProcessing = await buyer.agent.post(`/api/v1/orders/${processingOrder.id}/cancel`);
  assert.equal(cancelProcessing.status, 409);
  assert.equal(cancelProcessing.body.error.code, "PAYMENT_IN_PROGRESS");
  assert.equal(
    (await payments.findOne({ orderId: new ObjectId(processingOrder.id) })).status,
    "processing",
  );
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(processingOrder.id) }), 0);

  // Leaving one order with a fresh pending payment keeps every ledger status represented.
  await placeOrder(buyer.agent, [moneyProduct.id]);
  const allStatuses = await payments.distinct("status");
  for (const status of ["pending", "processing", "succeeded", "failed", "expired"]) {
    assert.ok(allStatuses.includes(status), `expected a ${status} payment`);
  }

  // Payment status cannot be forced through any admin endpoint.
  const somePayment = await payments.findOne({ orderId: new ObjectId(processingOrder.id) });
  for (const response of [
    await admin.agent
      .patch(`/api/v1/admin/payments/${somePayment._id}`)
      .send({ status: "succeeded" }),
    await admin.agent.post(`/api/v1/admin/payments/${somePayment._id}/mark-paid`).send({}),
  ]) {
    assert.equal(response.status, 404);
  }
  assert.equal((await payments.findOne({ _id: somePayment._id })).status, "processing");
});

test("admin payment ledger filters, searches, paginates, and summarizes real payment records", async () => {
  const allPayments = await ctx.collections.get("payments").find().toArray();
  const allOrders = await ctx.collections.get("orders").find().toArray();
  const allUsers = await ctx.collections.get("users").find().toArray();
  assert.ok(allPayments.length >= 8);
  const expected = expectedPaymentSummary(allPayments);

  for (const status of ["pending", "processing", "succeeded", "failed", "expired"]) {
    assert.ok(expected.byStatus[status] >= 1, `expected at least one ${status} payment`);
  }

  // Cursor pagination walks the whole ledger newest-first without duplicates.
  const collected = [];
  let cursor = null;
  let pages = 0;
  do {
    const url = `/api/v1/admin/payments?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const response = await admin.agent.get(url).expect(200);
    assert.ok(response.body.data.length <= 2);
    assert.ok(response.body.summary);
    collected.push(...response.body.data);
    cursor = response.body.pageInfo.nextCursor;
    pages += 1;
    assert.ok(pages < 40, "pagination should terminate");
  } while (cursor);
  assert.ok(pages >= 2);
  assert.equal(collected.length, allPayments.length);
  assert.equal(new Set(collected.map((payment) => payment.id)).size, allPayments.length);
  assert.deepEqual(
    collected.map((payment) => payment.id),
    newestFirst(allPayments).map((payment) => String(payment._id)),
  );
  for (const payment of collected) {
    assert.ok(payment.orderNumber);
    assert.ok(payment.buyer && payment.buyer.id && payment.buyer.email);
    assert.ok(payment.orderStatus);
    assert.ok(Array.isArray(payment.orderItems));
    assert.ok("providerReference" in payment);
  }
  assertNoStorageKeys(collected, "payments page");

  const firstPage = await admin.agent.get("/api/v1/admin/payments?limit=2").expect(200);
  assert.equal(firstPage.body.summary.total, expected.total);
  assert.deepEqual(firstPage.body.summary.byStatus, expected.byStatus);
  assert.deepEqual(firstPage.body.summary.byStatusAmountMinor, expected.byStatusAmountMinor);
  assert.equal(firstPage.body.summary.succeededAmountMinor, expected.succeededAmountMinor);
  assert.equal(firstPage.body.summary.pendingAmountMinor, expected.pendingAmountMinor);
  assert.equal(firstPage.body.summary.failedCount, expected.failedCount);
  assert.equal(firstPage.body.summary.expiredCount, expected.expiredCount);
  assert.deepEqual(firstPage.body.summary.byProvider, expected.byProvider);

  // Status filters narrow rows while the summary keeps the unfiltered status totals.
  for (const status of ["pending", "processing", "succeeded", "failed", "expired"]) {
    const response = await admin.agent
      .get(`/api/v1/admin/payments?status=${status}&limit=50`)
      .expect(200);
    assert.equal(response.body.data.length, expected.byStatus[status]);
    assert.ok(response.body.data.every((payment) => payment.status === status));
    assert.equal(response.body.summary.byStatus[status], expected.byStatus[status]);
  }

  const failedPage = await admin.agent
    .get("/api/v1/admin/payments?status=failed&limit=50")
    .expect(200);
  assert.ok(failedPage.body.data.every((payment) => payment.status === "failed"));
  assert.equal(failedPage.body.summary.total, allPayments.length);

  // Provider filter (case-insensitive) scopes both rows and summary.
  const sslcommerz = await admin.agent
    .get("/api/v1/admin/payments?provider=SSLCOMMERZ&limit=50")
    .expect(200);
  assert.ok(sslcommerz.body.data.length > 0);
  assert.ok(sslcommerz.body.data.every((payment) => payment.provider === "sslcommerz"));
  assert.equal(sslcommerz.body.summary.total, sslcommerz.body.data.length);

  const stripe = await admin.agent.get("/api/v1/admin/payments?provider=stripe").expect(200);
  assert.deepEqual(stripe.body.data, []);
  assert.equal(stripe.body.summary.total, 0);
  assert.deepEqual(stripe.body.summary.byProvider, []);

  // Search by order number matches the order's payment with enrichment.
  const byOrder = await admin.agent
    .get(`/api/v1/admin/payments?q=${encodeURIComponent(paidOrder.orderNumber)}&limit=50`)
    .expect(200);
  assert.ok(byOrder.body.data.some((payment) => payment.id === paidOrder.payment.id));
  const paidRow = byOrder.body.data.find((payment) => payment.id === paidOrder.payment.id);
  assert.equal(paidRow.orderNumber, paidOrder.orderNumber);
  assert.equal(paidRow.orderStatus, "paid");
  assert.equal(paidRow.buyer.id, buyer.user.id);
  assert.equal(paidRow.buyer.email, buyer.user.email);
  assert.equal(paidRow.orderTotalMinor, 4800);
  assert.deepEqual(paidRow.orderItems, ["Ledger Math Templates", "Blockable Templates"]);
  assert.equal(byOrder.body.data.length, 1);
  assert.equal(byOrder.body.summary.total, 1);

  // Search by buyer email returns every payment for that buyer.
  const emailQuery = buyer.user.email;
  const pattern = new RegExp(regexEscape(emailQuery), "i");
  const matchingOrderIds = new Set(
    allOrders.filter((order) => pattern.test(order.orderNumber)).map((order) => String(order._id)),
  );
  const matchingUserIds = new Set(
    allUsers
      .filter((user) => pattern.test(user.email) || pattern.test(user.name))
      .map((user) => String(user._id)),
  );
  const expectedBuyerPayments = allPayments.filter(
    (payment) =>
      matchingOrderIds.has(String(payment.orderId)) ||
      matchingUserIds.has(String(payment.buyerUserId)),
  );
  const byBuyer = await admin.agent
    .get(`/api/v1/admin/payments?q=${encodeURIComponent(emailQuery)}&limit=50`)
    .expect(200);
  assert.equal(byBuyer.body.data.length, expectedBuyerPayments.length);
  assert.equal(byBuyer.body.summary.total, expectedBuyerPayments.length);
  assert.ok(byBuyer.body.data.some((payment) => payment.id === paidOrder.payment.id));
  assert.ok(byBuyer.body.data.every((payment) => payment.buyer?.email === buyer.user.email));

  const byName = await admin.agent
    .get(`/api/v1/admin/payments?q=${encodeURIComponent("Bea Buyer")}&limit=50`)
    .expect(200);
  assert.equal(byName.body.summary.total, expectedBuyerPayments.length);

  const noMatches = await admin.agent
    .get("/api/v1/admin/payments?q=no-such-payment-zzz")
    .expect(200);
  assert.deepEqual(noMatches.body.data, []);
  assert.equal(noMatches.body.summary.total, 0);

  // Combined provider + status filter.
  const combined = await admin.agent
    .get("/api/v1/admin/payments?provider=sslcommerz&status=failed&limit=50")
    .expect(200);
  assert.equal(combined.body.data.length, expected.byStatus.failed);
  assert.equal(combined.body.summary.total, expected.total);

  // Query validation and cursor errors.
  for (const url of [
    "/api/v1/admin/payments?status=bogus",
    "/api/v1/admin/payments?limit=51",
    `/api/v1/admin/payments?q=${"x".repeat(101)}`,
    "/api/v1/admin/payments?unknown=1",
  ]) {
    const response = await admin.agent.get(url);
    assert.equal(response.status, 422, `${url} -> ${response.status}`);
    assert.equal(response.body.error.code, "VALIDATION_ERROR");
  }
  const badCursor = await admin.agent.get("/api/v1/admin/payments?cursor=not-a-cursor");
  assert.equal(badCursor.status, 400);
  assert.equal(badCursor.body.error.code, "INVALID_CURSOR");

  // A cursor from one filter cannot be reused with another filter.
  const pageOne = await admin.agent
    .get("/api/v1/admin/payments?limit=2&status=pending")
    .expect(200);
  if (pageOne.body.pageInfo.nextCursor) {
    const wrongFilter = await admin.agent.get(
      `/api/v1/admin/payments?limit=2&status=succeeded&cursor=${encodeURIComponent(pageOne.body.pageInfo.nextCursor)}`,
    );
    assert.equal(wrongFilter.status, 400);
    assert.equal(wrongFilter.body.error.code, "INVALID_CURSOR");
  }
});

test("admin review moderation requires a reason, recomputes ratings, and keeps seller views reason-free", async () => {
  const anonymous = freshAgent(ctx.app);
  const rita = await createBuyer(ctx, { name: "Rita Reviewer" });
  const stranger = await createBuyer(ctx, { name: "Sid Stranger" });

  const ritaOrder = await placeOrder(rita.agent, [blockProduct.id]);
  await payExistingOrder(ctx, rita.agent, ritaOrder);

  const before = (await anonymous.get(`/api/v1/products/${blockProduct.slug}`).expect(200)).body
    .data;
  const created = await rita.agent
    .post(`/api/v1/products/${blockProduct.id}/reviews`)
    .send({ rating: 5, title: "Superb templates", body: "Clear files and easy to customise." })
    .expect(201);
  const reviewId = created.body.data.id;
  assert.equal(created.body.data.status, "published");

  const expectedAverage = round2(
    (before.ratingAvg * before.ratingCount + 5) / (before.ratingCount + 1),
  );
  const afterCreate = (await anonymous.get(`/api/v1/products/${blockProduct.slug}`).expect(200))
    .body.data;
  assert.equal(afterCreate.ratingCount, before.ratingCount + 1);
  assert.equal(afterCreate.ratingAvg, expectedAverage);
  const publicReviews = await anonymous
    .get(`/api/v1/products/${blockProduct.slug}/reviews?limit=50`)
    .expect(200);
  assert.ok(publicReviews.body.data.some((review) => review.id === reviewId));

  // Non-admins cannot moderate reviews or touch someone else's review.
  const forbiddenList = await rita.agent.get("/api/v1/reviews");
  assert.equal(forbiddenList.status, 403);
  const strangerEdit = await stranger.agent
    .patch(`/api/v1/reviews/${reviewId}`)
    .send({ title: "Hijacked" });
  assert.equal(strangerEdit.status, 403);
  assert.equal(strangerEdit.body.error.code, "FORBIDDEN");
  const strangerDelete = await stranger.agent.delete(`/api/v1/reviews/${reviewId}`);
  assert.equal(strangerDelete.status, 403);
  const selfModerate = await rita.agent
    .patch(`/api/v1/reviews/${reviewId}`)
    .send({ status: "hidden", moderationReason: "Trying to hide my own review" });
  assert.equal(selfModerate.status, 403);
  assert.equal(selfModerate.body.error.code, "FORBIDDEN");

  for (const body of [
    {},
    { status: "hidden" },
    { status: "removed" },
    { status: "hidden", moderationReason: "no" },
    { status: "published", moderationReason: "Should not be accepted here" },
  ]) {
    const response = await admin.agent.patch(`/api/v1/reviews/${reviewId}`).send(body);
    assert.equal(response.status, 422, JSON.stringify(body));
    assert.equal(response.body.error.code, "VALIDATION_ERROR");
  }

  const hideReason = "Review contains unverified claims about licensing terms.";
  const hidden = await admin.agent
    .patch(`/api/v1/reviews/${reviewId}`)
    .send({ status: "hidden", moderationReason: hideReason })
    .expect(200);
  assert.equal(hidden.body.data.status, "hidden");
  assert.equal(hidden.body.data.moderationReason, hideReason);
  assert.ok(hidden.body.data.moderatedAt);

  const afterHide = (await anonymous.get(`/api/v1/products/${blockProduct.slug}`).expect(200)).body
    .data;
  assert.equal(afterHide.ratingCount, before.ratingCount);
  assert.equal(afterHide.ratingAvg, before.ratingAvg);
  const publicAfterHide = await anonymous
    .get(`/api/v1/products/${blockProduct.slug}/reviews?limit=50`)
    .expect(200);
  assert.ok(!publicAfterHide.body.data.some((review) => review.id === reviewId));

  const adminHidden = await admin.agent
    .get(`/api/v1/reviews?status=hidden&productId=${blockProduct.id}&limit=50`)
    .expect(200);
  const hiddenRow = adminHidden.body.data.find((review) => review.id === reviewId);
  assert.ok(hiddenRow);
  assert.equal(hiddenRow.moderationReason, hideReason);
  assert.equal(hiddenRow.buyerUserId, rita.user.id);

  const byBuyerFilter = await admin.agent
    .get(`/api/v1/reviews?buyerUserId=${rita.user.id}&status=hidden&limit=50`)
    .expect(200);
  assert.ok(byBuyerFilter.body.data.some((review) => review.id === reviewId));

  const sellerHidden = await seller.agent
    .get("/api/v1/seller/reviews?status=hidden&limit=50")
    .expect(200);
  const sellerHiddenRow = sellerHidden.body.data.find((review) => review.id === reviewId);
  assert.ok(sellerHiddenRow);
  assert.equal(sellerHiddenRow.status, "hidden");
  assert.ok(!("moderationReason" in sellerHiddenRow));
  assert.ok(!JSON.stringify(sellerHidden.body).includes(hideReason));

  const removeReason = "Removed after repeated policy violations.";
  const removed = await admin.agent
    .patch(`/api/v1/reviews/${reviewId}`)
    .send({ status: "removed", moderationReason: removeReason })
    .expect(200);
  assert.equal(removed.body.data.status, "removed");
  assert.equal(removed.body.data.moderationReason, removeReason);
  const authorEdit = await rita.agent
    .patch(`/api/v1/reviews/${reviewId}`)
    .send({ title: "Editing a removed review" });
  assert.equal(authorEdit.status, 409);
  assert.equal(authorEdit.body.error.code, "REVIEW_NOT_EDITABLE");

  const sellerRemoved = await seller.agent
    .get("/api/v1/seller/reviews?status=removed&limit=50")
    .expect(200);
  const sellerRemovedRow = sellerRemoved.body.data.find((review) => review.id === reviewId);
  assert.ok(sellerRemovedRow);
  assert.equal(sellerRemovedRow.status, "removed");
  assert.ok(!("moderationReason" in sellerRemovedRow));
  assert.ok(!JSON.stringify(sellerRemoved.body).includes(removeReason));

  // Restoring publishes the review again and clears the moderation reason.
  const republished = await admin.agent
    .patch(`/api/v1/reviews/${reviewId}`)
    .send({ status: "published" })
    .expect(200);
  assert.equal(republished.body.data.status, "published");
  assert.equal(republished.body.data.moderationReason, null);
  const afterRepublish = (await anonymous.get(`/api/v1/products/${blockProduct.slug}`).expect(200))
    .body.data;
  assert.equal(afterRepublish.ratingCount, before.ratingCount + 1);
  assert.equal(afterRepublish.ratingAvg, expectedAverage);
  const publicAfterRepublish = await anonymous
    .get(`/api/v1/products/${blockProduct.slug}/reviews?limit=50`)
    .expect(200);
  assert.ok(publicAfterRepublish.body.data.some((review) => review.id === reviewId));

  // The dashboard reflects the live review state immediately.
  const dashboard = await admin.agent.get("/api/v1/admin/dashboard").expect(200);
  const allReviews = await ctx.collections.get("reviews").find().toArray();
  const publishedReviews = allReviews.filter((review) => review.status === "published");
  assert.equal(dashboard.body.data.reviews.total, allReviews.length);
  assert.equal(dashboard.body.data.reviews.published, publishedReviews.length);
  assert.equal(
    dashboard.body.data.reviews.averageRating,
    round2(sum(publishedReviews.map((review) => review.rating)) / publishedReviews.length),
  );
  assert.ok(dashboard.body.data.queues.recentReviews.some((review) => review.id === reviewId));

  // Admin deletion removes the review and recomputes the product rating again.
  const deleted = await admin.agent.delete(`/api/v1/reviews/${reviewId}`).expect(200);
  assert.deepEqual(deleted.body.data, { id: reviewId, productId: blockProduct.id });
  assert.equal(await ctx.collections.get("reviews").findOne({ _id: new ObjectId(reviewId) }), null);
  const afterDelete = (await anonymous.get(`/api/v1/products/${blockProduct.slug}`).expect(200))
    .body.data;
  assert.equal(afterDelete.ratingCount, before.ratingCount);
  assert.equal(afterDelete.ratingAvg, before.ratingAvg);

  const deleteAgain = await admin.agent.delete(`/api/v1/reviews/${reviewId}`);
  assert.equal(deleteAgain.status, 404);
  assert.equal(deleteAgain.body.error.code, "REVIEW_NOT_FOUND");
});

test("admin dashboard aggregates live MongoDB data, queues, rankings, and monthly trends", async () => {
  // Generate a real download event so the dashboard download counters are non-zero.
  const fileId = blockProduct.files[0].id;
  await buyer.agent
    .get(`/api/v1/buyer/downloads/${paidOrder.id}/${blockProduct.id}/${fileId}`)
    .buffer(true)
    .parse(binaryParser)
    .expect(200);

  // Make sure the moderation queues have fresh entries to surface.
  const queuedApplicant = await createPendingSeller(ctx, {
    name: "Quinn Queue",
    storeName: "Quinn Queue Store",
    description: "Queued storefront waiting for admin review.",
  });
  const queuedProduct = await createDraftProduct(seller.agent, {
    categoryId: category.id,
    title: "Queue Review Product",
    slug: "queue-review-product",
    priceMinor: 1200,
  });
  await uploadImage(seller.agent, queuedProduct.id).expect(201);
  await uploadFile(seller.agent, queuedProduct.id).expect(201);
  await seller.agent.post(`/api/v1/products/${queuedProduct.id}/submit`).expect(200);

  const response = await admin.agent.get("/api/v1/admin/dashboard").expect(200);
  const dashboard = response.body.data;
  assertNoStorageKeys(dashboard, "dashboard");

  const now = new Date();
  assert.ok(Math.abs(now.getTime() - new Date(dashboard.generatedAt).getTime()) < 15_000);
  assert.equal(dashboard.currency, "USD");
  const since30Days = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const usersCollection = ctx.collections.get("users");
  const applicationsCollection = ctx.collections.get("sellerApplications");
  const productsCollection = ctx.collections.get("products");
  const ordersCollection = ctx.collections.get("orders");
  const paymentsCollection = ctx.collections.get("payments");
  const reviewsCollection = ctx.collections.get("reviews");
  const categoriesCollection = ctx.collections.get("categories");
  const downloadsCollection = ctx.collections.get("downloadEvents");

  const [
    allUsers,
    allApplications,
    allProducts,
    allOrders,
    allPayments,
    allReviews,
    allCategories,
    allDownloads,
  ] = await Promise.all([
    usersCollection.find().toArray(),
    applicationsCollection.find().toArray(),
    productsCollection.find().toArray(),
    ordersCollection.find().toArray(),
    paymentsCollection.find().toArray(),
    reviewsCollection.find().toArray(),
    categoriesCollection.find().toArray(),
    downloadsCollection.find().toArray(),
  ]);

  // Users.
  assert.equal(dashboard.users.total, allUsers.length);
  assert.deepEqual(dashboard.users.byRole, {
    admin: allUsers.filter((user) => user.role === "admin").length,
    seller: allUsers.filter((user) => user.role === "seller").length,
    buyer: allUsers.filter((user) => user.role === "buyer").length,
  });
  assert.deepEqual(dashboard.users.byStatus, {
    active: allUsers.filter((user) => user.status === "active").length,
    suspended: allUsers.filter((user) => user.status === "suspended").length,
  });
  assert.equal(dashboard.users.active, dashboard.users.byStatus.active);
  assert.equal(dashboard.users.suspended, dashboard.users.byStatus.suspended);
  assert.equal(
    dashboard.users.activeAdmins,
    allUsers.filter((user) => user.role === "admin" && user.status === "active").length,
  );
  assert.equal(
    dashboard.users.newLast30Days,
    allUsers.filter((user) => new Date(user.createdAt) >= since30Days).length,
  );
  assert.ok(dashboard.users.total >= 8);

  // Seller applications.
  assert.equal(dashboard.sellerApplications.total, allApplications.length);
  const applicationCounts = countBy(allApplications, "status");
  assert.deepEqual(dashboard.sellerApplications.byStatus, {
    pending: applicationCounts.pending ?? 0,
    approved: applicationCounts.approved ?? 0,
    rejected: applicationCounts.rejected ?? 0,
  });
  assert.equal(dashboard.sellerApplications.pending, applicationCounts.pending ?? 0);
  assert.equal(dashboard.sellerApplications.approved, applicationCounts.approved ?? 0);
  assert.equal(dashboard.sellerApplications.rejected, applicationCounts.rejected ?? 0);

  // Products.
  assert.equal(dashboard.products.total, allProducts.length);
  const productCounts = countBy(allProducts, "status");
  assert.deepEqual(dashboard.products.byStatus, {
    draft: productCounts.draft ?? 0,
    pending_review: productCounts.pending_review ?? 0,
    approved: productCounts.approved ?? 0,
    rejected: productCounts.rejected ?? 0,
    archived: productCounts.archived ?? 0,
  });
  assert.equal(dashboard.products.pendingReview, productCounts.pending_review ?? 0);
  assert.equal(dashboard.products.approved, productCounts.approved ?? 0);
  assert.equal(
    dashboard.products.featured,
    allProducts.filter((product) => product.status === "approved" && product.featured).length,
  );
  assert.equal(dashboard.products.unitsSold, sum(allProducts.map((product) => product.totalSales)));

  // Orders and money splits.
  assert.equal(dashboard.orders.total, allOrders.length);
  const orderCounts = countBy(allOrders, "status");
  assert.deepEqual(dashboard.orders.byStatus, {
    pending_payment: orderCounts.pending_payment ?? 0,
    paid: orderCounts.paid ?? 0,
    cancelled: orderCounts.cancelled ?? 0,
    refunded: orderCounts.refunded ?? 0,
  });
  assert.equal(dashboard.orders.pendingPayment, orderCounts.pending_payment ?? 0);
  assert.equal(dashboard.orders.paid, orderCounts.paid ?? 0);
  const paidOrders = allOrders.filter((order) => order.status === "paid");
  const paidRevenueMinor = sum(paidOrders.map((order) => order.totalMinor));
  assert.ok(paidOrders.length >= 2);
  assert.equal(dashboard.orders.paidRevenueMinor, paidRevenueMinor);
  assert.equal(
    dashboard.orders.commissionMinor,
    sum(paidOrders.flatMap((order) => order.items.map((item) => item.commissionMinor))),
  );
  assert.equal(
    dashboard.orders.sellerEarningsMinor,
    sum(paidOrders.flatMap((order) => order.items.map((item) => item.sellerEarningsMinor))),
  );
  assert.equal(
    dashboard.orders.unitsSold,
    sum(paidOrders.flatMap((order) => order.items.map((item) => item.quantity))),
  );
  assert.equal(
    dashboard.orders.averageOrderValueMinor,
    Math.round(paidRevenueMinor / paidOrders.length),
  );
  assert.equal(
    dashboard.orders.pendingValueMinor,
    sum(
      allOrders
        .filter((order) => order.status === "pending_payment")
        .map((order) => order.totalMinor),
    ),
  );

  // Payments mirror the ledger summary computed by MongoDB.
  const paymentSummary = expectedPaymentSummary(allPayments);
  assert.equal(dashboard.payments.total, paymentSummary.total);
  assert.deepEqual(dashboard.payments.byStatus, paymentSummary.byStatus);
  assert.deepEqual(dashboard.payments.byStatusAmountMinor, paymentSummary.byStatusAmountMinor);
  assert.deepEqual(dashboard.payments.byProvider, paymentSummary.byProvider);
  assert.equal(dashboard.payments.succeededAmountMinor, paymentSummary.succeededAmountMinor);
  assert.equal(dashboard.payments.pendingAmountMinor, paymentSummary.pendingAmountMinor);
  assert.equal(dashboard.payments.failedCount, paymentSummary.failedCount);
  assert.equal(dashboard.payments.expiredCount, paymentSummary.expiredCount);

  // Reviews.
  assert.equal(dashboard.reviews.total, allReviews.length);
  const reviewCounts = countBy(allReviews, "status");
  assert.deepEqual(dashboard.reviews.byStatus, {
    published: reviewCounts.published ?? 0,
    hidden: reviewCounts.hidden ?? 0,
    removed: reviewCounts.removed ?? 0,
  });
  const publishedReviews = allReviews.filter((review) => review.status === "published");
  assert.equal(
    dashboard.reviews.averageRating,
    publishedReviews.length > 0
      ? round2(sum(publishedReviews.map((review) => review.rating)) / publishedReviews.length)
      : 0,
  );
  assert.equal(
    dashboard.reviews.allReviewsAverageRating,
    allReviews.length > 0
      ? round2(sum(allReviews.map((review) => review.rating)) / allReviews.length)
      : 0,
  );
  assert.deepEqual(
    dashboard.reviews.ratingDistribution,
    [5, 4, 3, 2, 1].map((rating) => ({
      rating,
      count: allReviews.filter((review) => review.rating === rating).length,
    })),
  );

  // Categories and downloads.
  assert.equal(dashboard.categories.total, allCategories.length);
  assert.equal(dashboard.categories.active, allCategories.filter((entry) => entry.isActive).length);
  assert.equal(dashboard.categories.inactive, allCategories.length - dashboard.categories.active);
  assert.equal(dashboard.downloads.total, allDownloads.length);
  assert.ok(dashboard.downloads.total >= 1);
  assert.equal(
    dashboard.downloads.last30Days,
    allDownloads.filter((event) => new Date(event.downloadedAt) >= since30Days).length,
  );
  assert.equal(
    dashboard.downloads.uniqueBuyers,
    new Set(allDownloads.map((event) => String(event.buyerUserId))).size,
  );

  // Monthly buckets: exactly 12 zero-filled UTC months ending with the current month.
  assert.equal(dashboard.monthly.length, 12);
  const trendStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  const expectedBuckets = [];
  for (let index = 0; index < 12; index += 1) {
    const date = new Date(
      Date.UTC(trendStart.getUTCFullYear(), trendStart.getUTCMonth() + index, 1),
    );
    expectedBuckets.push({
      month: monthKey(date),
      orders: 0,
      paidOrders: 0,
      revenueMinor: 0,
      commissionMinor: 0,
      sellerEarningsMinor: 0,
      unitsSold: 0,
    });
  }
  const bucketByMonth = new Map(expectedBuckets.map((bucket) => [bucket.month, bucket]));
  assert.equal(dashboard.monthly[11].month, monthKey(now));
  for (const order of allOrders) {
    if (new Date(order.createdAt) >= trendStart) {
      bucketByMonth.get(monthKey(order.createdAt)).orders += 1;
    }
    if (order.status === "paid" && order.paidAt && new Date(order.paidAt) >= trendStart) {
      const bucket = bucketByMonth.get(monthKey(order.paidAt));
      bucket.paidOrders += 1;
      bucket.revenueMinor += Number(order.totalMinor);
      bucket.commissionMinor += sum(order.items.map((item) => item.commissionMinor));
      bucket.sellerEarningsMinor += sum(order.items.map((item) => item.sellerEarningsMinor));
      bucket.unitsSold += sum(order.items.map((item) => item.quantity));
    }
  }
  assert.deepEqual(
    dashboard.monthly.map((bucket) => ({
      month: bucket.month,
      orders: bucket.orders,
      paidOrders: bucket.paidOrders,
      revenueMinor: bucket.revenueMinor,
      commissionMinor: bucket.commissionMinor,
      sellerEarningsMinor: bucket.sellerEarningsMinor,
      unitsSold: bucket.unitsSold,
    })),
    expectedBuckets,
  );
  assert.ok(
    dashboard.monthly.every(
      (bucket) => typeof bucket.label === "string" && bucket.label.length > 0,
    ),
  );
  assert.equal(
    sum(dashboard.monthly.map((bucket) => bucket.revenueMinor)),
    dashboard.orders.paidRevenueMinor,
  );

  // Top products derive from paid order line items, not catalog counters.
  const productGroups = new Map();
  for (const order of paidOrders) {
    for (const item of order.items) {
      const key = String(item.productId);
      const entry = productGroups.get(key) ?? {
        productId: key,
        unitsSold: 0,
        revenueMinor: 0,
        orderIds: new Set(),
      };
      entry.unitsSold += item.quantity;
      entry.revenueMinor += Number(item.subtotalMinor);
      entry.orderIds.add(String(order._id));
      productGroups.set(key, entry);
    }
  }
  const productById = new Map(allProducts.map((product) => [String(product._id), product]));
  const expectedTopProducts = [...productGroups.values()]
    .sort(
      (left, right) =>
        right.revenueMinor - left.revenueMinor ||
        right.unitsSold - left.unitsSold ||
        left.productId.localeCompare(right.productId),
    )
    .slice(0, 5)
    .map((entry) => {
      const product = productById.get(entry.productId);
      return {
        productId: entry.productId,
        title: product?.title ?? "Removed product",
        slug: product?.slug ?? null,
        status: product?.status ?? null,
        unitsSold: entry.unitsSold,
        revenueMinor: entry.revenueMinor,
        paidOrders: entry.orderIds.size,
        ratingAvg: Number(product?.ratingAvg ?? 0),
        ratingCount: Number(product?.ratingCount ?? 0),
      };
    });
  assert.deepEqual(dashboard.topProducts, expectedTopProducts);
  assert.ok(dashboard.topProducts.length >= 2);
  assert.ok(dashboard.topProducts.some((product) => product.productId === moneyProduct.id));
  assert.ok(dashboard.topProducts.some((product) => product.productId === blockProduct.id));

  // Top sellers derive from paid order line items with storefront lookup.
  const sellerGroups = new Map();
  for (const order of paidOrders) {
    for (const item of order.items) {
      const key = String(item.sellerId);
      const entry = sellerGroups.get(key) ?? {
        sellerId: key,
        unitsSold: 0,
        grossSalesMinor: 0,
        commissionMinor: 0,
        sellerEarningsMinor: 0,
        orderIds: new Set(),
      };
      entry.unitsSold += item.quantity;
      entry.grossSalesMinor += Number(item.subtotalMinor);
      entry.commissionMinor += item.commissionMinor;
      entry.sellerEarningsMinor += item.sellerEarningsMinor;
      entry.orderIds.add(String(order._id));
      sellerGroups.set(key, entry);
    }
  }
  const userById = new Map(allUsers.map((user) => [String(user._id), user]));
  const expectedTopSellers = [...sellerGroups.values()]
    .sort(
      (left, right) =>
        right.grossSalesMinor - left.grossSalesMinor ||
        right.unitsSold - left.unitsSold ||
        left.sellerId.localeCompare(right.sellerId),
    )
    .slice(0, 5)
    .map((entry) => {
      const store = allApplications.find(
        (application) =>
          application.status === "approved" && String(application.userId) === entry.sellerId,
      );
      const user = userById.get(entry.sellerId);
      return {
        sellerId: entry.sellerId,
        storeName: store?.storeName ?? user?.name ?? "Unknown seller",
        storeSlug: store?.slug ?? null,
        unitsSold: entry.unitsSold,
        grossSalesMinor: entry.grossSalesMinor,
        commissionMinor: entry.commissionMinor,
        sellerEarningsMinor: entry.sellerEarningsMinor,
        paidOrders: entry.orderIds.size,
      };
    });
  assert.deepEqual(dashboard.topSellers, expectedTopSellers);
  assert.equal(dashboard.topSellers[0].sellerId, seller.user.id);
  assert.equal(
    dashboard.topSellers[0].grossSalesMinor,
    dashboard.topSellers[0].commissionMinor + dashboard.topSellers[0].sellerEarningsMinor,
  );
  assert.equal(dashboard.topSellers[0].storeName, "Sana Paper Studio");

  // Queues: newest 5 of each actionable state, with applicant/user enrichment.
  const expectedPendingApplications = newestFirst(
    allApplications.filter((application) => application.status === "pending"),
  ).slice(0, 5);
  assert.deepEqual(
    dashboard.queues.pendingApplications.map((application) => application.id),
    expectedPendingApplications.map((application) => String(application._id)),
  );
  assert.ok(
    dashboard.queues.pendingApplications.some(
      (application) => application.id === queuedApplicant.application.id,
    ),
  );
  for (const application of dashboard.queues.pendingApplications) {
    assert.equal(application.status, "pending");
    const applicantDoc = userById.get(application.userId);
    assert.ok(applicantDoc);
    assert.deepEqual(application.applicant, {
      id: String(applicantDoc._id),
      name: applicantDoc.name,
      email: applicantDoc.email,
      role: applicantDoc.role,
      status: applicantDoc.status,
    });
  }

  const expectedPendingProducts = newestFirst(
    allProducts.filter((product) => product.status === "pending_review"),
  ).slice(0, 5);
  assert.deepEqual(
    dashboard.queues.pendingProducts.map((product) => product.id),
    expectedPendingProducts.map((product) => String(product._id)),
  );
  assert.ok(dashboard.queues.pendingProducts.some((product) => product.id === queuedProduct.id));
  assert.ok(
    dashboard.queues.pendingProducts.every((product) => product.status === "pending_review"),
  );

  const expectedPendingOrders = newestFirst(
    allOrders.filter((order) => order.status === "pending_payment"),
  ).slice(0, 5);
  assert.deepEqual(
    dashboard.queues.pendingOrders.map((order) => order.id),
    expectedPendingOrders.map((order) => String(order._id)),
  );
  assert.ok(dashboard.queues.pendingOrders.every((order) => order.status === "pending_payment"));
  assert.ok(dashboard.queues.pendingOrders.every((order) => "payment" in order));

  const expectedRecentReviews = newestFirst(allReviews).slice(0, 5);
  assert.deepEqual(
    dashboard.queues.recentReviews.map((review) => review.id),
    expectedRecentReviews.map((review) => String(review._id)),
  );
  assert.ok(
    dashboard.queues.recentReviews.every(
      (review) => typeof review.authorName === "string" && "moderationReason" in review,
    ),
  );
});

test("admin role management allows another active admin but protects self and the last active admin", async () => {
  const tempA = await createAdmin(ctx);
  const tempB = await createAdmin(ctx);

  // Another active admin can suspend an admin target; sessions are revoked at once.
  const suspendedAdmin = await tempB.agent
    .patch(`/api/v1/users/${tempA.user.id}`)
    .send({ status: "suspended", suspensionReason: "Administrative review pending" })
    .expect(200);
  assert.equal(suspendedAdmin.body.data.role, "admin");
  assert.equal(suspendedAdmin.body.data.status, "suspended");
  await tempA.agent.get("/api/v1/admin/dashboard").expect(401);
  const blockedAdminSignIn = await signIn(ctx.app, {
    email: tempA.user.email,
    password: DEFAULT_PASSWORD,
  });
  assert.ok([401, 403].includes(blockedAdminSignIn.response.status));

  const adminCanSignInAgain = await tempB.agent
    .patch(`/api/v1/users/${tempA.user.id}`)
    .send({ status: "active" })
    .expect(200);
  assert.equal(adminCanSignInAgain.body.data.status, "active");
  const freshTempA = await signIn(ctx.app, {
    email: tempA.user.email,
    password: DEFAULT_PASSWORD,
  });
  assert.equal(freshTempA.response.status, 200);
  await freshTempA.agent.get("/api/v1/admin/dashboard").expect(200);

  // Another active admin can demote an admin target; access changes immediately.
  const demotedAdmin = await tempB.agent
    .patch(`/api/v1/users/${tempA.user.id}`)
    .send({ role: "buyer" })
    .expect(200);
  assert.equal(demotedAdmin.body.data.role, "buyer");
  const revokedByRole = await freshTempA.agent.get("/api/v1/admin/dashboard");
  assert.equal(revokedByRole.status, 403);
  assert.equal(revokedByRole.body.error.code, "FORBIDDEN");

  // Admin accounts cannot be granted or re-granted through the API.
  const regrant = await tempB.agent.patch(`/api/v1/users/${tempA.user.id}`).send({ role: "admin" });
  assert.equal(regrant.status, 403);
  assert.equal(regrant.body.error.code, "ROLE_NOT_ALLOWED");

  // Self role/status changes are always forbidden, even for another admin.
  const selfDemote = await tempB.agent
    .patch(`/api/v1/users/${tempB.user.id}`)
    .send({ role: "buyer" });
  assert.equal(selfDemote.status, 403);
  assert.equal(selfDemote.body.error.code, "SELF_MODIFICATION_FORBIDDEN");
  const selfSuspend = await tempB.agent
    .patch(`/api/v1/users/${tempB.user.id}`)
    .send({ status: "suspended", suspensionReason: "Should never work" });
  assert.equal(selfSuspend.status, 403);
  assert.equal(selfSuspend.body.error.code, "SELF_MODIFICATION_FORBIDDEN");
  const tempBAfter = await ctx.collections
    .get("users")
    .findOne({ _id: new ObjectId(tempB.user.id) });
  assert.equal(tempBAfter.role, "admin");
  assert.equal(tempBAfter.status, "active");

  // Collapse to one active administrator (the shared fixture) to test defense in depth.
  await ctx.collections
    .get("users")
    .updateMany(
      { _id: { $ne: new ObjectId(admin.user.id) }, role: "admin" },
      { $set: { role: "buyer", updatedAt: new Date() } },
    );
  const soleAdminCount = await ctx.collections
    .get("users")
    .countDocuments({ role: "admin", status: "active" });
  assert.equal(soleAdminCount, 1);

  // Real API: the sole admin cannot self-demote or self-suspend.
  for (const body of [
    { role: "buyer" },
    { role: "seller" },
    { status: "suspended", suspensionReason: "Stepping down" },
  ]) {
    const response = await admin.agent.patch(`/api/v1/users/${admin.user.id}`).send(body);
    assert.equal(response.status, 403, JSON.stringify(body));
    assert.equal(response.body.error.code, "SELF_MODIFICATION_FORBIDDEN");
  }
  const stillSoleAdmin = await ctx.collections
    .get("users")
    .findOne({ _id: new ObjectId(admin.user.id) });
  assert.equal(stillSoleAdmin.role, "admin");
  assert.equal(stillSoleAdmin.status, "active");

  // Service-level guard: removing the last active admin returns LAST_ADMIN_PROTECTED
  // even if another caller claims to be an active admin.
  const usersService = await import("../src/modules/users/users.service.js");
  const fabricatedActor = {
    id: String(new ObjectId()),
    role: "admin",
    status: "active",
  };
  for (const input of [
    { role: "buyer" },
    { role: "seller" },
    { status: "suspended", suspensionReason: "Removing the last administrator" },
  ]) {
    await assert.rejects(
      () => usersService.updateUser(new ObjectId(admin.user.id), fabricatedActor, input),
      (error) => {
        assert.equal(error.status, 409);
        assert.equal(error.code, "LAST_ADMIN_PROTECTED");
        return true;
      },
    );
  }
  const finalSoleAdmin = await ctx.collections
    .get("users")
    .findOne({ _id: new ObjectId(admin.user.id) });
  assert.equal(finalSoleAdmin.role, "admin");
  assert.equal(finalSoleAdmin.status, "active");
  assert.equal(
    await ctx.collections.get("users").countDocuments({ role: "admin", status: "active" }),
    1,
  );
});
