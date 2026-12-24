import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
  createAdmin,
  createApprovedProduct,
  createApprovedSeller,
  createBuyer,
  createCategory,
  createPendingSeller,
  createTestContext,
  signUp,
  uniqueEmail,
} from "./helpers.js";

const ctx = await createTestContext();
let admin;
let category;

before(async () => {
  admin = await createAdmin(ctx);
  category = await createCategory(admin.agent, {
    name: "UI Kits",
    slug: "ui-kits",
    description: "Interface kits and design systems.",
  });
});

after(async () => {
  await ctx.teardown();
});

test("buyer submits a pending application, cannot use seller tools, and approval promotes them to seller", async () => {
  const buyer = await createBuyer(ctx, { name: "Bea Applicant" });

  const created = await buyer.agent
    .post("/api/v1/seller-applications")
    .send({ storeName: "Bea's UI Studio", description: "Hand-crafted interface kits." })
    .expect(201);

  const application = created.body.data;
  assert.equal(application.status, "pending");
  assert.equal(application.storeName, "Bea's UI Studio");
  assert.equal(application.rejectionReason, null);
  assert.equal(application.userId, buyer.user.id);
  assert.ok(application.submittedAt);
  assert.equal(application.reviewedAt, null);

  // Account remains a buyer while the application is pending.
  const me = await buyer.agent.get("/api/v1/me").expect(200);
  assert.equal(me.body.data.role, "buyer");

  const mine = await buyer.agent.get("/api/v1/seller-applications/mine").expect(200);
  assert.equal(mine.body.data.id, application.id);
  assert.equal(mine.body.data.status, "pending");

  // One application per user.
  const duplicate = await buyer.agent
    .post("/api/v1/seller-applications")
    .send({ storeName: "Second Store", description: "Another store." });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "APPLICATION_EXISTS");

  // Pending applicants have no seller access at all.
  for (const [method, path, body] of [
    ["get", "/api/v1/seller/dashboard"],
    ["get", "/api/v1/seller/profile"],
    ["get", "/api/v1/seller/reports"],
    ["get", "/api/v1/seller/sales"],
    ["get", "/api/v1/seller/reviews"],
    ["get", "/api/v1/products/manage"],
    [
      "post",
      "/api/v1/products",
      {
        categoryId: category.id,
        title: "Nope",
        summary: "A summary long enough.",
        description: "A description long enough for validation.",
        priceMinor: 1000,
        licenseType: "personal",
      },
    ],
    ["get", "/api/v1/products/manage/000000000000000000000001"],
  ]) {
    const response = await buyer.agent[method](path).send(body);
    assert.equal(response.status, 403, `${method} ${path} -> ${JSON.stringify(response.body)}`);
  }

  // Old submit endpoint no longer exists.
  const removedSubmit = await buyer.agent.post(
    `/api/v1/seller-applications/${application.id}/submit`,
  );
  assert.equal(removedSubmit.status, 404);

  // Buyers cannot list or review applications.
  await buyer.agent.get("/api/v1/seller-applications").expect(403);
  await buyer.agent
    .post(`/api/v1/seller-applications/${application.id}/review`)
    .send({ decision: "approve" })
    .expect(403);

  // Another buyer cannot read or edit someone else's application.
  const other = await createBuyer(ctx, { name: "Oscar Other" });
  await other.agent.get(`/api/v1/seller-applications/${application.id}`).expect(403);
  await other.agent
    .patch(`/api/v1/seller-applications/${application.id}`)
    .send({ description: "Hijacked description." })
    .expect(403);
  await other.agent
    .get("/api/v1/seller-applications/mine")
    .expect(200)
    .expect((response) => {
      assert.equal(response.body.data, null);
    });

  // Owner edits while pending keep the status pending.
  const edited = await buyer.agent
    .patch(`/api/v1/seller-applications/${application.id}`)
    .send({ description: "Updated: hand-crafted interface kits and templates." })
    .expect(200);
  assert.equal(edited.body.data.status, "pending");
  assert.equal(edited.body.data.description, "Updated: hand-crafted interface kits and templates.");

  // Owner cannot force approval by sending status/role fields.
  const forged = await buyer.agent
    .patch(`/api/v1/seller-applications/${application.id}`)
    .send({ status: "approved" });
  assert.equal(forged.status, 422);
  assert.equal(forged.body.error.code, "VALIDATION_ERROR");

  // Admin lists pending applications.
  const listed = await admin.agent
    .get("/api/v1/seller-applications?status=pending&limit=50")
    .expect(200);
  assert.ok(listed.body.data.some((item) => item.id === application.id));

  // Admin approval promotes the buyer to seller.
  const approved = await admin.agent
    .post(`/api/v1/seller-applications/${application.id}/review`)
    .send({ decision: "approve" })
    .expect(200);
  assert.equal(approved.body.data.status, "approved");
  assert.ok(approved.body.data.reviewedAt);

  // Existing session immediately carries the seller role.
  const promoted = await buyer.agent.get("/api/v1/me").expect(200);
  assert.equal(promoted.body.data.role, "seller");
  const dashboard = await buyer.agent.get("/api/v1/seller/dashboard").expect(200);
  assert.equal(dashboard.body.data.store.storeName, "Bea's UI Studio");

  // Approved applications cannot be reviewed again or edited by the seller.
  const again = await admin.agent
    .post(`/api/v1/seller-applications/${application.id}/review`)
    .send({ decision: "reject", reason: "Too late." });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "APPLICATION_STATE_CONFLICT");
  await buyer.agent
    .patch(`/api/v1/seller-applications/${application.id}`)
    .send({ description: "Edit after approval." })
    .expect(403);

  // Sellers cannot apply again.
  await buyer.agent
    .post("/api/v1/seller-applications")
    .send({ storeName: "Another Store", description: "Nope." })
    .expect(403);

  // Admin can still read the application; another seller cannot.
  await admin.agent.get(`/api/v1/seller-applications/${application.id}`).expect(200);
  const seller2 = await createApprovedSeller(ctx, admin.agent, {
    name: "Second Seller",
    storeName: "Second Storefront",
  });
  await seller2.agent.get(`/api/v1/seller-applications/${application.id}`).expect(403);

  // Unauthenticated sellers endpoints are 401.
  const { freshAgent } = await import("./helpers.js");
  await freshAgent(ctx.app).get("/api/v1/seller-applications/mine").expect(401);
});

test("rejection requires a reason, is visible to the applicant, and blocked sellers can revise and resubmit", async () => {
  const pending = await createPendingSeller(ctx, {
    name: "Rita Rejected",
    storeName: "Rita Templates",
    description: "Slide templates.",
  });
  const applicationId = pending.application.id;

  // Rejecting without a reason is rejected by validation.
  const noReason = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "reject" });
  assert.equal(noReason.status, 422);
  assert.equal(noReason.body.error.code, "VALIDATION_ERROR");

  const rejected = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "reject", reason: "Describe the products you plan to sell." })
    .expect(200);
  assert.equal(rejected.body.data.status, "rejected");
  assert.equal(rejected.body.data.rejectionReason, "Describe the products you plan to sell.");
  assert.ok(rejected.body.data.reviewedAt);

  // The applicant sees the rejection reason.
  const mine = await pending.agent.get("/api/v1/seller-applications/mine").expect(200);
  assert.equal(mine.body.data.status, "rejected");
  assert.equal(mine.body.data.rejectionReason, "Describe the products you plan to sell.");

  // Rejected applicants still have no seller access.
  const me = await pending.agent.get("/api/v1/me").expect(200);
  assert.equal(me.body.data.role, "buyer");
  await pending.agent.get("/api/v1/seller/dashboard").expect(403);
  await pending.agent.get("/api/v1/seller/reports").expect(403);

  // rejected -> pending on edit, clearing the previous rejection.
  const resubmitted = await pending.agent
    .patch(`/api/v1/seller-applications/${applicationId}`)
    .send({
      description: "Presentation templates and pitch decks for startup teams.",
      storeName: "Rita Deck Shop",
    })
    .expect(200);
  assert.equal(resubmitted.body.data.status, "pending");
  assert.equal(resubmitted.body.data.rejectionReason, null);
  assert.equal(resubmitted.body.data.storeName, "Rita Deck Shop");
  assert.equal(resubmitted.body.data.slug, "rita-deck-shop");
  assert.equal(resubmitted.body.data.reviewedAt, null);

  // While pending again the user is still just a buyer.
  await pending.agent.get("/api/v1/seller/dashboard").expect(403);

  // Reject again, then resubmit and approve.
  await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "reject", reason: "Still incomplete." })
    .expect(200);
  const second = await pending.agent
    .patch(`/api/v1/seller-applications/${applicationId}`)
    .send({ description: "Presentation templates, pitch decks, and a full icon set." })
    .expect(200);
  assert.equal(second.body.data.status, "pending");

  const approved = await admin.agent
    .post(`/api/v1/seller-applications/${applicationId}/review`)
    .send({ decision: "approve" })
    .expect(200);
  assert.equal(approved.body.data.status, "approved");
  const promoted = await pending.agent.get("/api/v1/me").expect(200);
  assert.equal(promoted.body.data.role, "seller");
});

test("suspended applicants cannot be approved as sellers", async () => {
  const pending = await createPendingSeller(ctx, {
    name: "Sam Suspended",
    storeName: "Sam Sounds",
    description: "Audio packs.",
  });

  await admin.agent
    .patch(`/api/v1/users/${pending.user.id}`)
    .send({ status: "suspended", suspensionReason: "Under review" })
    .expect(200);

  const review = await admin.agent
    .post(`/api/v1/seller-applications/${pending.application.id}/review`)
    .send({ decision: "approve" });
  assert.equal(review.status, 409);
  assert.equal(review.body.error.code, "USER_SUSPENDED");

  const storedApplication = await ctx.collections
    .get("sellerApplications")
    .findOne({ storeName: "Sam Sounds" });
  assert.equal(storedApplication.status, "pending");
  const storedUser = await ctx.collections.get("users").findOne({ email: pending.user.email });
  assert.equal(storedUser.role, "buyer");
});

test("application validation rejects bad payloads and duplicate store slugs are made unique", async () => {
  const buyer = await createBuyer(ctx, { name: "Val Validator" });
  const short = await buyer.agent
    .post("/api/v1/seller-applications")
    .send({ storeName: "A", description: "Too short" });
  assert.equal(short.status, 422);

  const extra = await buyer.agent
    .post("/api/v1/seller-applications")
    .send({ storeName: "Valid Store", description: "Valid description.", status: "approved" });
  assert.equal(extra.status, 422);

  const first = await createPendingSeller(ctx, {
    name: "First Dupe",
    storeName: "Pixel Foundry",
  });
  const second = await createPendingSeller(ctx, {
    name: "Second Dupe",
    storeName: "Pixel Foundry",
  });
  assert.equal(first.application.slug, "pixel-foundry");
  assert.equal(second.application.slug, "pixel-foundry-2");
});

test("seller profile can be viewed and updated, and public seller listings reflect approved stores", async () => {
  const admin2 = admin;
  const seller = await createApprovedSeller(ctx, admin2.agent, {
    name: "Priya Profile",
    storeName: "Priya Pixels",
    description: "Original illustration packs.",
  });

  const profile = await seller.agent.get("/api/v1/seller/profile").expect(200);
  assert.equal(profile.body.data.storeName, "Priya Pixels");
  assert.equal(profile.body.data.description, "Original illustration packs.");
  assert.equal(profile.body.data.ownerName, "Priya Profile");
  assert.equal(profile.body.data.status, "approved");
  assert.equal(profile.body.data.stats.totalProducts, 0);
  assert.equal(profile.body.data.sales.grossSalesMinor, 0);

  const updated = await seller.agent
    .patch("/api/v1/seller/profile")
    .send({ storeName: "Priya Pixel Atelier", description: "Illustration packs and brushes." })
    .expect(200);
  assert.equal(updated.body.data.storeName, "Priya Pixel Atelier");
  assert.equal(updated.body.data.slug, "priya-pixel-atelier");
  assert.equal(updated.body.data.description, "Illustration packs and brushes.");

  const empty = await seller.agent.patch("/api/v1/seller/profile").send({});
  assert.equal(empty.status, 422);
  const forged = await seller.agent
    .patch("/api/v1/seller/profile")
    .send({ status: "approved", userId: seller.user.id });
  assert.equal(forged.status, 422);

  // Buyers and anonymous visitors cannot update or view seller-private profile.
  const buyer = await createBuyer(ctx, { name: "Curious Buyer" });
  await buyer.agent.get("/api/v1/seller/profile").expect(403);
  await buyer.agent.patch("/api/v1/seller/profile").send({ description: "Nope" }).expect(403);

  // A store without approved products is not listed publicly yet.
  const before = await buyer.agent.get("/api/v1/sellers?limit=12").expect(200);
  assert.ok(!before.body.data.some((item) => item.slug === "priya-pixel-atelier"));

  await createApprovedProduct(ctx, admin2.agent, seller.agent, {
    categoryId: category.id,
    title: "Atelier Brush Pack",
    summary: "Sixty hand-inked Procreate brushes for editorial illustration.",
    description:
      "Sixty hand-inked brushes tested at print resolution, with a short guide on pressure settings and layering.",
    tags: ["brushes", "illustration"],
    priceMinor: 2400,
  });

  const afterList = await buyer.agent.get("/api/v1/sellers?limit=12").expect(200);
  const listed = afterList.body.data.find((item) => item.slug === "priya-pixel-atelier");
  assert.ok(listed);
  assert.equal(listed.productCount, 1);
  assert.equal(listed.ownerName, "Priya Profile");

  const publicSeller = await buyer.agent.get("/api/v1/sellers/priya-pixel-atelier").expect(200);
  assert.equal(publicSeller.body.data.storeName, "Priya Pixel Atelier");
  assert.equal(publicSeller.body.data.productCount, 1);

  // Old slug is gone after rename.
  await buyer.agent.get("/api/v1/sellers/priya-pixels").expect(404);
});

test("a buyer sign-up with a forbidden duplicate store slug update is contained", async () => {
  // Two pending applicants with identical store names get distinct slugs.
  const first = await createPendingSeller(ctx, { name: "Slug One", storeName: "Shared Slugs" });
  const second = await createPendingSeller(ctx, { name: "Slug Two", storeName: "Different Name" });
  assert.ok(first.application.slug.startsWith("shared-slugs"));

  const renamed = await second.agent
    .patch(`/api/v1/seller-applications/${second.application.id}`)
    .send({ storeName: "Shared Slugs" })
    .expect(200);
  assert.equal(renamed.body.data.slug, "shared-slugs-2");
  assert.notEqual(renamed.body.data.slug, first.application.slug);
});

test("unrelated users cannot read another applicant's private data via users endpoint", async () => {
  const buyer = await signUp(ctx.app, { name: "Nora Nosy", email: uniqueEmail("nosy") });
  await buyer.agent.get(`/api/v1/users/${buyer.user.id}`).expect(403);
  await buyer.agent.get("/api/v1/users").expect(403);
});
