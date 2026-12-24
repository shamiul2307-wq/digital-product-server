import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ObjectId } from "mongodb";
import {
  DEFAULT_PASSWORD,
  agentWithBearer,
  createAdmin,
  createApprovedProduct,
  createApprovedSeller,
  createBuyer,
  createCategory,
  createTestContext,
  freshAgent,
} from "./helpers.js";

// Low limits make the fixed-window limiters observable without slow tests.
const ctx = await createTestContext({
  env: {
    CATALOG_RATE_LIMIT_MAX: "4",
    CATALOG_RATE_LIMIT_WINDOW_MS: "60000",
    CHECKOUT_RATE_LIMIT_MAX: "3",
    CHECKOUT_RATE_LIMIT_WINDOW_MS: "60000",
  },
});

after(async () => {
  await ctx.teardown();
});

const admin = await createAdmin(ctx);
const seller = await createApprovedSeller(ctx, admin.agent, {
  name: "Selin Seller",
  storeName: "Selin Studio",
});
const category = await createCategory(admin.agent, {
  name: "Security Kits",
  slug: "security-kits",
});
const product = await createApprovedProduct(ctx, admin.agent, seller.agent, {
  categoryId: category.id,
  title: "Secure Session Toolkit",
  slug: "secure-session-toolkit",
  priceMinor: 2000,
});
const buyerOne = await createBuyer(ctx, { name: "Bella Bearer" });
const buyerTwo = await createBuyer(ctx, { name: "Boris Bearer" });

test("signed bearer tokens authenticate API requests without cookies and reject tampering", async () => {
  const authAgent = freshAgent(ctx.app);
  const signIn = await authAgent
    .post("/api/auth/sign-in/email")
    .set("Origin", "http://localhost:3000")
    .send({ email: buyerOne.user.email, password: DEFAULT_PASSWORD })
    .expect(200);
  assert.equal(signIn.body.user.id, buyerOne.user.id);

  const token = signIn.headers["set-auth-token"];
  assert.ok(token, "sign-in should expose a signed session token");
  assert.match(
    String(signIn.headers["access-control-expose-headers"] ?? ""),
    /set-auth-token/i,
    "browser clients must be allowed to read set-auth-token",
  );

  // A cookie-less agent using only Authorization: Bearer <token> is authenticated.
  const bearer = agentWithBearer(ctx.app, token);
  const dashboard = await bearer.get("/api/v1/buyer/dashboard").expect(200);
  assert.equal(dashboard.body.data.buyer.id, buyerOne.user.id);
  const orders = await bearer.get("/api/v1/orders").expect(200);
  assert.ok(Array.isArray(orders.body.data));
  const quote = await bearer
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: product.id }] })
    .expect(200);
  assert.equal(quote.body.data.totalMinor, 2000);

  // RLS still applies to bearer sessions: buyers cannot reach admin tooling.
  await bearer.get("/api/v1/admin/dashboard").expect(403);
  await bearer.get("/api/v1/admin/payments").expect(403);

  // Tampered, unsigned, and garbage tokens are rejected with 401.
  const [tokenPart] = token.split(".");
  const rejectedTokens = [
    `${token}extra`,
    `${tokenPart}.invalidsignature`,
    ` ${token}x`,
    tokenPart,
    "not-a-token",
    "a.b.c",
    token.split("").reverse().join(""),
  ];
  for (const candidate of rejectedTokens) {
    const agent = freshAgent(ctx.app);
    const response = await agent.get("/api/v1/orders").set("Authorization", `Bearer ${candidate}`);
    assert.equal(response.status, 401, `token variant accepted: ${candidate.slice(0, 24)}`);
    assert.equal(response.body.error.code, "UNAUTHENTICATED");
  }

  // A non-Bearer authorization scheme is ignored.
  const basic = await freshAgent(ctx.app)
    .get("/api/v1/orders")
    .set("Authorization", `Basic ${Buffer.from("a:b").toString("base64")}`);
  assert.equal(basic.status, 401);

  // Without any credential, protected endpoints stay closed.
  await freshAgent(ctx.app).get("/api/v1/orders").expect(401);

  // Suspending the account immediately invalidates an otherwise valid bearer token.
  await ctx.collections
    .get("users")
    .updateOne({ _id: new ObjectId(buyerOne.user.id) }, { $set: { status: "suspended" } });
  const suspended = await bearer.get("/api/v1/buyer/dashboard");
  assert.equal(suspended.status, 403);
  assert.equal(suspended.body.error.code, "ACCOUNT_SUSPENDED");
  await ctx.collections
    .get("users")
    .updateOne({ _id: new ObjectId(buyerOne.user.id) }, { $set: { status: "active" } });
  await bearer.get("/api/v1/buyer/dashboard").expect(200);
});

test("RBAC and ownership checks protect orders, checkout quotes, and buyer tools from other roles", async () => {
  const anonymous = freshAgent(ctx.app);

  const created = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: product.id }] })
    .expect(201);
  const orderId = created.body.data.id;

  // Non-owners cannot read, pay, or cancel someone else's order.
  for (const response of [
    await buyerTwo.agent.get(`/api/v1/orders/${orderId}`),
    await buyerTwo.agent.post(`/api/v1/orders/${orderId}/pay`),
    await buyerTwo.agent.post(`/api/v1/orders/${orderId}/cancel`),
  ]) {
    assert.equal(response.status, 403);
    assert.equal(response.body.error.code, "FORBIDDEN");
  }

  // Sellers can neither read orders nor start a payment session.
  for (const response of [
    await seller.agent.get(`/api/v1/orders/${orderId}`),
    await seller.agent.post(`/api/v1/orders/${orderId}/pay`),
    await seller.agent.post(`/api/v1/orders/${orderId}/cancel`),
    await seller.agent.get("/api/v1/orders"),
  ]) {
    assert.equal(response.status, 403);
    assert.equal(response.body.error.code, "FORBIDDEN");
  }

  // Admins may read any order for support, but never pay or cancel it on the buyer's behalf.
  const adminRead = await admin.agent.get(`/api/v1/orders/${orderId}`).expect(200);
  assert.equal(adminRead.body.data.id, orderId);
  assert.equal(adminRead.body.data.buyerUserId, buyerOne.user.id);
  for (const response of [
    await admin.agent.post(`/api/v1/orders/${orderId}/pay`),
    await admin.agent.post(`/api/v1/orders/${orderId}/cancel`),
  ]) {
    assert.equal(response.status, 403);
    assert.equal(response.body.error.code, "FORBIDDEN");
  }

  // Anonymous callers are unauthenticated before any role check.
  await anonymous.get(`/api/v1/orders/${orderId}`).expect(401);
  await anonymous.post(`/api/v1/orders/${orderId}/pay`).expect(401);
  await anonymous.get("/api/v1/orders").expect(401);

  // Rejected payment attempts never create gateway sessions.
  const attempts = await ctx.collections
    .get("paymentAttempts")
    .countDocuments({ orderId: new ObjectId(orderId) });
  assert.equal(attempts, 0);

  // Malformed and missing identifiers are handled distinctly.
  const invalidId = await buyerOne.agent.get("/api/v1/orders/not-an-object-id");
  assert.equal(invalidId.status, 422);
  assert.equal(invalidId.body.error.code, "VALIDATION_ERROR");
  const missingId = new ObjectId().toString();
  const missingBuyer = await buyerOne.agent.get(`/api/v1/orders/${missingId}`);
  assert.equal(missingBuyer.status, 404);
  assert.equal(missingBuyer.body.error.code, "ORDER_NOT_FOUND");
  const missingAdmin = await admin.agent.get(`/api/v1/orders/${missingId}`);
  assert.equal(missingAdmin.status, 404);
  assert.equal(missingAdmin.body.error.code, "ORDER_NOT_FOUND");

  // A buyer's order list is always scoped to themselves, even with buyerUserId injection.
  const injected = await buyerOne.agent
    .get(`/api/v1/orders?buyerUserId=${buyerTwo.user.id}`)
    .expect(200);
  assert.equal(injected.body.data.length, 1);
  assert.equal(injected.body.data[0].id, orderId);
  const adminFiltered = await admin.agent
    .get(`/api/v1/orders?buyerUserId=${buyerTwo.user.id}`)
    .expect(200);
  assert.deepEqual(adminFiltered.body.data, []);

  // Role checks on checkout quotes and buyer-only tooling.
  await anonymous
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: product.id }] })
    .expect(401);
  for (const agent of [seller.agent, admin.agent]) {
    const quote = await agent
      .post("/api/v1/checkout/quote")
      .send({ items: [{ productId: product.id }] });
    assert.equal(quote.status, 403);
    assert.equal(quote.body.error.code, "FORBIDDEN");
    await agent.get("/api/v1/buyer/dashboard").expect(403);
    await agent.get("/api/v1/buyer/profile").expect(403);
  }
  await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: product.id, priceMinor: 1 }], totalMinor: 1 })
    .expect(422);
});

test("catalog reads are rate limited per IP while checkout is budgeted per buyer", async () => {
  // Catalog: four requests succeed, the fifth is throttled.
  for (let index = 0; index < 4; index += 1) {
    const response = await freshAgent(ctx.app).get("/api/v1/products?limit=5");
    assert.equal(response.status, 200, `catalog request ${index + 1}`);
    assert.equal(response.headers["ratelimit-limit"], "4");
    assert.equal(String(response.headers["ratelimit-remaining"]), String(3 - index));
  }
  const throttled = await freshAgent(ctx.app).get("/api/v1/products?limit=5");
  assert.equal(throttled.status, 429);
  assert.equal(throttled.body.error.code, "RATE_LIMITED");
  assert.equal(throttled.headers["ratelimit-limit"], "4");
  assert.ok(Number(throttled.headers["retry-after"]) >= 1);

  // Checkout: quote + order creation share a three-request budget per buyer.
  const budgetBuyer = await createBuyer(ctx, { name: "Rita Rate" });
  const otherBuyer = await createBuyer(ctx, { name: "Rami Rate" });
  const first = await budgetBuyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: product.id }] })
    .expect(200);
  assert.equal(first.headers["ratelimit-limit"], "3");
  assert.equal(first.headers["ratelimit-remaining"], "2");
  const second = await budgetBuyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: product.id }] })
    .expect(200);
  assert.equal(second.headers["ratelimit-remaining"], "1");
  const third = await budgetBuyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: product.id }] })
    .expect(201);
  assert.equal(third.headers["ratelimit-remaining"], "0");

  const blockedQuote = await budgetBuyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: product.id }] });
  assert.equal(blockedQuote.status, 429);
  assert.equal(blockedQuote.body.error.code, "RATE_LIMITED");
  assert.ok(Number(blockedQuote.headers["retry-after"]) >= 1);
  const blockedOrder = await budgetBuyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: product.id }] });
  assert.equal(blockedOrder.status, 429);

  // Another buyer from the same IP has an independent budget.
  const otherQuote = await otherBuyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: product.id }] })
    .expect(200);
  assert.equal(otherQuote.body.data.totalMinor, 2000);
  assert.equal(otherQuote.headers["ratelimit-remaining"], "2");
});
