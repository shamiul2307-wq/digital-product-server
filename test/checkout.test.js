import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ObjectId } from "mongodb";
import {
  PDF_BYTES,
  createAdmin,
  createApprovedProduct,
  createApprovedSeller,
  createBuyer,
  createCategory,
  createDraftProduct,
  createPayableOrder,
  createTestContext,
  freshAgent,
  payExistingOrder,
} from "./helpers.js";

const ctx = await createTestContext();

after(async () => {
  await ctx.teardown();
});

const admin = await createAdmin(ctx);
const seller = await createApprovedSeller(ctx, admin.agent, {
  name: "Cora Checkout",
  storeName: "Cora Checkout Co",
});
const category = await createCategory(admin.agent, {
  name: "Checkout Kits",
  slug: "checkout-kits",
});

const kitA = await createApprovedProduct(ctx, admin.agent, seller.agent, {
  categoryId: category.id,
  title: "Checkout Alpha Kit",
  slug: "checkout-alpha-kit",
  summary: "A reliable first product for checkout flows.",
  description: "A complete kit with working files and a clear getting-started guide.",
  priceMinor: 2500,
  tags: ["checkout"],
});
const kitB = await createApprovedProduct(ctx, admin.agent, seller.agent, {
  categoryId: category.id,
  title: "Checkout Beta Kit",
  slug: "checkout-beta-kit",
  summary: "A second product for multi-item orders.",
  description: "A complementary kit that pairs well with the alpha product.",
  priceMinor: 4500,
  tags: ["checkout"],
});
const cheapKit = await createApprovedProduct(ctx, admin.agent, seller.agent, {
  categoryId: category.id,
  title: "Checkout Cheap Kit",
  slug: "checkout-cheap-kit",
  summary: "An inexpensive add-on below the welcome discount threshold.",
  description: "A small utility pack intended for low-value order tests.",
  priceMinor: 1500,
  tags: ["checkout"],
});
const draftKit = await createDraftProduct(seller.agent, {
  categoryId: category.id,
  title: "Checkout Draft Kit",
  priceMinor: 900,
});

const orders = ctx.collections.get("orders");
const payments = ctx.collections.get("payments");
const attempts = ctx.collections.get("paymentAttempts");
const entitlements = ctx.collections.get("entitlements");
const discounts = ctx.collections.get("discounts");
const products = ctx.collections.get("products");
const productFiles = ctx.collections.get("productFiles");

const DAY_MS = 24 * 60 * 60 * 1000;

async function insertDiscount({
  code,
  type = "percent",
  percentBps = 1000,
  amountMinor = null,
  currency = "USD",
  minSubtotalMinor = 2000,
  isActive = true,
  startsAt = null,
  endsAt = null,
  maxRedemptions = null,
  redemptionCount = 0,
}) {
  const now = new Date();
  await discounts.insertOne({
    _id: new ObjectId(),
    code,
    type,
    percentBps,
    amountMinor,
    currency,
    minSubtotalMinor,
    isActive,
    startsAt,
    endsAt,
    maxRedemptions,
    redemptionCount,
    createdAt: now,
    updatedAt: now,
  });
}

await insertDiscount({ code: "WELCOME10" });
await insertDiscount({
  code: "ONCE5",
  type: "fixed",
  percentBps: null,
  amountMinor: 500,
  minSubtotalMinor: 0,
  maxRedemptions: 1,
});
await insertDiscount({ code: "EXPIRED10", endsAt: new Date(Date.now() - DAY_MS) });
await insertDiscount({ code: "FUTURE10", startsAt: new Date(Date.now() + DAY_MS) });
await insertDiscount({ code: "INACTIVE10", isActive: false });
await insertDiscount({
  code: "EURFIVE",
  type: "fixed",
  percentBps: null,
  amountMinor: 500,
  currency: "EUR",
  minSubtotalMinor: 0,
});

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function binaryParser(res, callback) {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

function getBinary(agent, path) {
  return agent.get(path).buffer(true).parse(binaryParser);
}

function postForm(path, body) {
  return freshAgent(ctx.app).post(path).type("form").send(body);
}

async function dashboardDownloads(buyerAgent) {
  const dashboard = await buyerAgent.get("/api/v1/buyer/dashboard").expect(200);
  return dashboard.body.data.downloads;
}

async function assertFailedAttempt({
  orderId,
  tranId,
  paymentFailureCode,
  attemptFailureCode,
  verificationResult = "invalid",
}) {
  const [order, payment, attempt] = await Promise.all([
    orders.findOne({ _id: new ObjectId(orderId) }),
    payments.findOne({ orderId: new ObjectId(orderId) }),
    attempts.findOne({ tranId }),
  ]);
  assert.equal(order.status, "pending_payment");
  assert.equal(order.paidAt, null);
  assert.equal(payment.status, "failed");
  assert.equal(payment.failureCode, paymentFailureCode);
  assert.equal(attempt.status, "failed");
  assert.equal(attempt.verificationResult, verificationResult);
  assert.equal(attempt.failureCode, attemptFailureCode);
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(orderId) }), 0);
}

test("checkout quotes and orders are priced on the server with discount allocation and reject client tampering", async () => {
  const buyer = await createBuyer(ctx, { name: "Quinn Quote" });

  // Single-line quote without a discount.
  const plain = await buyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: kitA.id }] })
    .expect(200);
  assert.equal(plain.body.data.subtotalMinor, 2500);
  assert.equal(plain.body.data.discountMinor, 0);
  assert.equal(plain.body.data.totalMinor, 2500);
  assert.equal(plain.body.data.discountCode, null);
  assert.equal(plain.body.data.discount, null);
  assert.deepEqual(plain.body.data.items[0], {
    productId: kitA.id,
    sellerId: seller.user.id,
    title: kitA.title,
    slug: kitA.slug,
    priceMinor: 2500,
    quantity: 1,
    subtotalMinor: 2500,
    discountMinor: 0,
    licenseType: "personal",
  });

  // Percentage discount is normalized (trimmed, upper-cased) and never claimed by a quote.
  const single = await buyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: kitA.id }], discountCode: "  welcome10 " })
    .expect(200);
  assert.equal(single.body.data.subtotalMinor, 2500);
  assert.equal(single.body.data.discountMinor, 250);
  assert.equal(single.body.data.totalMinor, 2250);
  assert.equal(single.body.data.discountCode, "WELCOME10");
  assert.deepEqual(single.body.data.discount, {
    code: "WELCOME10",
    type: "percent",
    percentBps: 1000,
    amountMinor: null,
  });
  assert.equal(single.body.data.items[0].discountMinor, 250);
  assert.equal(single.body.data.items[0].subtotalMinor, 2250);
  assert.equal((await discounts.findOne({ code: "WELCOME10" })).redemptionCount, 0);

  // Multi-line discounts are allocated proportionally by gross line value.
  const multi = await buyer.agent
    .post("/api/v1/checkout/quote")
    .send({
      items: [
        { productId: kitA.id, quantity: 1 },
        { productId: kitB.id, quantity: 1 },
      ],
      discountCode: "WELCOME10",
    })
    .expect(200);
  assert.equal(multi.body.data.subtotalMinor, 7000);
  assert.equal(multi.body.data.discountMinor, 700);
  assert.equal(multi.body.data.totalMinor, 6300);
  assert.deepEqual(
    multi.body.data.items.map((item) => [item.priceMinor, item.discountMinor, item.subtotalMinor]),
    [
      [2500, 250, 2250],
      [4500, 450, 4050],
    ],
  );

  // Quantity multiplies the gross line before discounting.
  const doubled = await buyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: kitA.id, quantity: 2 }], discountCode: "WELCOME10" })
    .expect(200);
  assert.equal(doubled.body.data.subtotalMinor, 5000);
  assert.equal(doubled.body.data.discountMinor, 500);
  assert.equal(doubled.body.data.totalMinor, 4500);

  // Empty discount codes behave like no discount at all.
  const blankCode = await buyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: kitA.id }], discountCode: "" })
    .expect(200);
  assert.equal(blankCode.body.data.discountCode, null);
  assert.equal(blankCode.body.data.totalMinor, 2500);

  // Ineligible discounts are rejected for both quote and order.
  for (const [productId, code] of [
    [cheapKit.id, "WELCOME10"],
    [kitA.id, "NO-SUCH-CODE"],
    [kitA.id, "EXPIRED10"],
    [kitA.id, "FUTURE10"],
    [kitA.id, "INACTIVE10"],
    [kitA.id, "EURFIVE"],
  ]) {
    const quote = await buyer.agent
      .post("/api/v1/checkout/quote")
      .send({ items: [{ productId }], discountCode: code });
    assert.equal(quote.status, 422, `${code} quote -> ${quote.status}`);
    assert.equal(quote.body.error.code, "DISCOUNT_NOT_APPLICABLE", code);
    const order = await buyer.agent
      .post("/api/v1/orders")
      .send({ items: [{ productId }], discountCode: code });
    assert.equal(order.status, 422, `${code} order -> ${order.status}`);
    assert.equal(order.body.error.code, "DISCOUNT_NOT_APPLICABLE", code);
  }
  assert.equal(await orders.countDocuments({ buyerUserId: new ObjectId(buyer.user.id) }), 0);

  // Client-supplied prices, totals, statuses, or unknown fields are rejected outright.
  const tamperedBodies = [
    { items: [{ productId: kitA.id, priceMinor: 1 }] },
    { items: [{ productId: kitA.id }], totalMinor: 1 },
    { items: [{ productId: kitA.id }], subtotalMinor: 1 },
    { items: [{ productId: kitA.id }], discountMinor: 2499 },
    { items: [{ productId: kitA.id }], discountCode: "WELCOME10", discount: { percentBps: 10000 } },
    { items: [{ productId: kitA.id }], status: "paid" },
    { items: [{ productId: kitA.id }], paymentStatus: "succeeded" },
    { items: [{ productId: kitA.id }], currency: "EUR" },
    { items: [{ productId: kitA.id, quantity: 0 }] },
    { items: [{ productId: kitA.id, quantity: 11 }] },
    { items: [{ productId: kitA.id, quantity: 1.5 }] },
    { items: [{ productId: kitA.id, quantity: "2" }] },
    { items: [{ productId: kitA.id }, { productId: kitA.id }] },
    { items: [{ productId: "not-an-object-id" }] },
    { items: [] },
    { items: Array.from({ length: 21 }, () => ({ productId: new ObjectId().toString() })) },
    {},
  ];
  for (const body of tamperedBodies) {
    const order = await buyer.agent.post("/api/v1/orders").send(body);
    assert.equal(order.status, 422, JSON.stringify(body).slice(0, 90));
    assert.equal(order.body.error.code, "VALIDATION_ERROR");
    const quote = await buyer.agent.post("/api/v1/checkout/quote").send(body);
    assert.equal(quote.status, 422, `quote ${JSON.stringify(body).slice(0, 90)}`);
    assert.equal(quote.body.error.code, "VALIDATION_ERROR");
  }
  for (const body of [
    { items: [{ productId: new ObjectId().toString() }] },
    { items: [{ productId: draftKit.id }] },
  ]) {
    const response = await buyer.agent.post("/api/v1/orders").send(body);
    assert.equal(response.status, 422);
    assert.equal(response.body.error.code, "PRODUCT_NOT_AVAILABLE");
  }
  assert.equal(await orders.countDocuments({ buyerUserId: new ObjectId(buyer.user.id) }), 0);

  // A valid order snapshots server prices, discount allocation, commission split, and pending payment.
  const created = await buyer.agent
    .post("/api/v1/orders")
    .send({
      items: [
        { productId: kitA.id, quantity: 1 },
        { productId: kitB.id, quantity: 1 },
      ],
      discountCode: "welcome10",
    })
    .expect(201);
  const order = created.body.data;
  assert.equal(order.status, "pending_payment");
  assert.equal(order.currency, "USD");
  assert.equal(order.subtotalMinor, 7000);
  assert.equal(order.discountMinor, 700);
  assert.equal(order.discountCode, "WELCOME10");
  assert.equal(order.totalMinor, 6300);
  assert.deepEqual(
    order.items.map((item) => [
      item.title,
      item.priceMinor,
      item.discountMinor,
      item.subtotalMinor,
      item.commissionMinor,
      item.sellerEarningsMinor,
    ]),
    [
      [kitA.title, 2500, 250, 2250, 225, 2025],
      [kitB.title, 4500, 450, 4050, 405, 3645],
    ],
  );
  assert.equal(sum(order.items.map((item) => item.commissionMinor)), 630);
  assert.equal(sum(order.items.map((item) => item.sellerEarningsMinor)), 5670);
  assert.equal(order.payment.provider, "sslcommerz");
  assert.equal(order.payment.status, "pending");
  assert.equal(order.payment.amountMinor, 6300);
  assert.equal((await discounts.findOne({ code: "WELCOME10" })).redemptionCount, 1);

  // Changing the live product price afterwards never rewrites the stored order snapshot.
  await products.updateOne({ _id: new ObjectId(kitA.id) }, { $set: { priceMinor: 3000 } });
  try {
    const reread = await buyer.agent.get(`/api/v1/orders/${order.id}`).expect(200);
    assert.equal(reread.body.data.totalMinor, 6300);
    assert.equal(reread.body.data.subtotalMinor, 7000);
    assert.equal(reread.body.data.discountMinor, 700);
    assert.equal(reread.body.data.items[0].priceMinor, 2500);
    assert.equal(reread.body.data.items[0].subtotalMinor, 2250);
    assert.equal(reread.body.data.payment.amountMinor, 6300);

    const repriced = await buyer.agent
      .post("/api/v1/checkout/quote")
      .send({
        items: [
          { productId: kitA.id, quantity: 1 },
          { productId: kitB.id, quantity: 1 },
        ],
        discountCode: "WELCOME10",
      })
      .expect(200);
    assert.equal(repriced.body.data.subtotalMinor, 7500);
    assert.equal(repriced.body.data.totalMinor, 6750);

    // The hosted session is requested for the stored snapshot amount, not the new catalog price.
    const initiated = await buyer.agent.post(`/api/v1/orders/${order.id}/pay`).expect(200);
    const session = initiated.body.data;
    assert.equal(session.amountMinor, 6300);
    assert.equal(session.currency, "USD");
    const call = ctx.gateway.calls.initiate.find((entry) => entry.tranId === session.tranId);
    assert.ok(call);
    assert.equal(call.params.total_amount, "63.00");
    assert.equal(call.params.currency, "USD");
    assert.equal(call.params.value_a, order.id);
    assert.equal(call.params.value_b, session.tranId);
    assert.equal(call.params.store_id, "test-store");
  } finally {
    await products.updateOne({ _id: new ObjectId(kitA.id) }, { $set: { priceMinor: 2500 } });
  }
});

test("payment initiation failures are recorded, retryable, and amount tampering is blocked server-side", async () => {
  const buyer = await createBuyer(ctx, { name: "Ian Initiate" });
  const created = await buyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitB.id }] })
    .expect(201);
  const order = created.body.data;

  ctx.gateway.failInitiations = true;
  let failure;
  try {
    failure = await buyer.agent.post(`/api/v1/orders/${order.id}/pay`);
  } finally {
    ctx.gateway.failInitiations = false;
  }
  assert.equal(failure.status, 502);
  assert.equal(failure.body.error.code, "PAYMENT_INITIATION_FAILED");
  const failureText = JSON.stringify(failure.body);
  for (const secret of ["test-store-password", "store_passwd", "gateway_unavailable", "503"]) {
    assert.ok(!failureText.includes(secret), `initiation error leaked ${secret}`);
  }

  const failedAttempt = await attempts.findOne({ orderId: new ObjectId(order.id) });
  assert.ok(failedAttempt);
  assert.equal(failedAttempt.status, "init_failed");
  assert.equal(failedAttempt.failureCode, "initiation_failed");
  assert.equal(failedAttempt.verificationResult, "not_checked");
  assert.equal(failedAttempt.gatewayUrl, null);
  assert.equal(failedAttempt.verificationAttempts, 0);
  const failedPayment = await payments.findOne({ orderId: new ObjectId(order.id) });
  assert.equal(failedPayment.status, "failed");
  assert.equal(failedPayment.failureCode, "initiation_failed");
  assert.equal((await orders.findOne({ _id: new ObjectId(order.id) })).status, "pending_payment");
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(order.id) }), 0);

  // The failed initiation left the order payable; retrying creates a fresh session.
  const retried = await buyer.agent.post(`/api/v1/orders/${order.id}/pay`).expect(200);
  const session = retried.body.data;
  assert.notEqual(session.tranId, failedAttempt.tranId);
  assert.equal(session.amountMinor, 4500);
  assert.equal(session.currency, "USD");
  assert.equal(session.reused, false);
  assert.equal(session.paymentStatus, "processing");
  assert.ok(session.gatewayUrl.startsWith(ctx.gateway.baseUrl));
  assert.equal((await payments.findOne({ orderId: new ObjectId(order.id) })).status, "processing");

  // If stored payment/order amounts drift apart, no gateway session is started.
  const secondBuyer = await createBuyer(ctx, { name: "Tess Tamper" });
  const secondCreated = await secondBuyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitB.id }] })
    .expect(201);
  const secondOrder = secondCreated.body.data;
  const secondPayment = await payments.findOne({ orderId: new ObjectId(secondOrder.id) });
  await payments.updateOne({ _id: secondPayment._id }, { $set: { amountMinor: 4400 } });
  const callsBefore = ctx.gateway.calls.initiate.length;
  const conflict = await secondBuyer.agent.post(`/api/v1/orders/${secondOrder.id}/pay`);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "PAYMENT_STATE_CONFLICT");
  assert.equal(ctx.gateway.calls.initiate.length, callsBefore);
  assert.equal(
    (await orders.findOne({ _id: new ObjectId(secondOrder.id) })).status,
    "pending_payment",
  );
});

test("invalid callback and IPN payloads are rejected with 400 and never mutate orders", async () => {
  const buyer = await createBuyer(ctx, { name: "Cleo Callback" });
  const { order, session } = await createPayableOrder(buyer.agent, { productId: kitA.id });

  const invalidRequests = [
    ["/api/v1/payments/sslcommerz/callback/success", {}],
    ["/api/v1/payments/sslcommerz/callback/success", { tran_id: session.tranId, status: "VALID" }],
    ["/api/v1/payments/sslcommerz/callback/success", { val_id: "val_only" }],
    ["/api/v1/payments/sslcommerz/callback/success", { tran_id: "pm_unknown", val_id: "val_x" }],
    ["/api/v1/payments/sslcommerz/callback/success", { tran_id: { $ne: null }, val_id: "val_x" }],
    ["/api/v1/payments/sslcommerz/callback/fail", {}],
    ["/api/v1/payments/sslcommerz/callback/fail", { tran_id: "pm_unknown" }],
    ["/api/v1/payments/sslcommerz/callback/cancel", {}],
    ["/api/v1/payments/sslcommerz/callback/cancel", { tran_id: "pm_unknown" }],
    ["/api/v1/payments/sslcommerz/ipn", {}],
    ["/api/v1/payments/sslcommerz/ipn", { tran_id: session.tranId, status: "PENDING" }],
    ["/api/v1/payments/sslcommerz/ipn", { tran_id: "pm_unknown", val_id: "val_x" }],
  ];

  for (const [path, body] of invalidRequests) {
    const response = await postForm(path, body);
    assert.equal(response.status, 400, `${path} ${JSON.stringify(body)}`);
    assert.equal(response.body.error.code, "INVALID_CALLBACK", `${path}`);
    assert.ok(!JSON.stringify(response.body).includes("test-store-password"));
  }

  const orderDoc = await orders.findOne({ _id: new ObjectId(order.id) });
  assert.equal(orderDoc.status, "pending_payment");
  const paymentDoc = await payments.findOne({ orderId: new ObjectId(order.id) });
  assert.equal(paymentDoc.status, "processing");
  const attemptDoc = await attempts.findOne({ tranId: session.tranId });
  assert.equal(attemptDoc.status, "pending");
  assert.equal(attemptDoc.verificationAttempts, 0);
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(order.id) }), 0);
});

test("gateway validation mismatches fail attempts without settling, then a verified retry succeeds", async () => {
  const buyer = await createBuyer(ctx, { name: "Mina Mismatch" });
  const created = await buyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitB.id }] })
    .expect(201);
  const order = created.body.data;
  const salesBefore = (await products.findOne({ _id: new ObjectId(kitB.id) })).totalSales;

  async function startSession() {
    const response = await buyer.agent.post(`/api/v1/orders/${order.id}/pay`).expect(200);
    return response.body.data;
  }
  async function successCallback(tranId, valId) {
    return postForm("/api/v1/payments/sslcommerz/callback/success", {
      tran_id: tranId,
      val_id: valId,
      status: "VALID",
    }).expect(303);
  }

  // 1. Amount mismatch (gateway reports 4499 instead of 4500).
  let session = await startSession();
  const wrongAmount = ctx.gateway.approve({ tranId: session.tranId, amountMinor: 4499 });
  let response = await successCallback(session.tranId, wrongAmount.val_id);
  assert.match(response.headers.location, /\/checkout\/failed\?orderId=/);
  assert.match(response.headers.location, /reason=amount_mismatch/);
  await assertFailedAttempt({
    orderId: order.id,
    tranId: session.tranId,
    paymentFailureCode: "amount_mismatch",
    attemptFailureCode: "amount_mismatch",
  });
  assert.equal((await attempts.findOne({ tranId: session.tranId })).verificationAttempts, 1);
  const wrongAmountTran = session.tranId;

  // 2. Currency mismatch (gateway reports EUR).
  session = await startSession();
  assert.notEqual(session.tranId, wrongAmountTran);
  const wrongCurrency = ctx.gateway.approve({
    tranId: session.tranId,
    amountMinor: 4500,
    currency: "EUR",
  });
  response = await successCallback(session.tranId, wrongCurrency.val_id);
  assert.match(response.headers.location, /reason=currency_mismatch/);
  await assertFailedAttempt({
    orderId: order.id,
    tranId: session.tranId,
    paymentFailureCode: "currency_mismatch",
    attemptFailureCode: "currency_mismatch",
  });

  // 3. Reference mismatch (validation record belongs to a different tran_id).
  session = await startSession();
  const otherTran = ctx.gateway.approve({
    tranId: `${session.tranId}-swapped`,
    amountMinor: 4500,
  });
  response = await successCallback(session.tranId, otherTran.val_id);
  assert.match(response.headers.location, /reason=reference_mismatch/);
  await assertFailedAttempt({
    orderId: order.id,
    tranId: session.tranId,
    paymentFailureCode: "reference_mismatch",
    attemptFailureCode: "reference_mismatch",
  });

  // 4. Non-VALID gateway status.
  session = await startSession();
  const invalidStatus = ctx.gateway.approve({
    tranId: session.tranId,
    amountMinor: 4500,
    status: "INVALID_TRANSACTION",
  });
  response = await successCallback(session.tranId, invalidStatus.val_id);
  assert.match(response.headers.location, /reason=invalid_status/);
  await assertFailedAttempt({
    orderId: order.id,
    tranId: session.tranId,
    paymentFailureCode: "invalid_status",
    attemptFailureCode: "invalid_status",
  });

  // 5. Unregistered val_id (gateway answers INVALID_TRANSACTION).
  session = await startSession();
  response = await successCallback(session.tranId, "val_never_registered");
  assert.match(response.headers.location, /reason=invalid_status/);
  await assertFailedAttempt({
    orderId: order.id,
    tranId: session.tranId,
    paymentFailureCode: "invalid_status",
    attemptFailureCode: "invalid_status",
  });

  // 6. A final verified attempt settles the order exactly once.
  session = await startSession();
  const approval = ctx.gateway.approve({
    tranId: session.tranId,
    amountMinor: 4500,
    currency: "USD",
  });
  response = await successCallback(session.tranId, approval.val_id);
  assert.equal(
    response.headers.location,
    `http://localhost:3000/checkout/success?orderId=${order.id}`,
  );

  const settled = await buyer.agent.get(`/api/v1/orders/${order.id}`).expect(200);
  assert.equal(settled.body.data.status, "paid");
  assert.ok(settled.body.data.paidAt);
  assert.equal(settled.body.data.payment.status, "succeeded");
  assert.equal(settled.body.data.payment.failureCode, null);
  assert.ok(settled.body.data.payment.paidAt);

  const succeededAttempt = await attempts.findOne({ tranId: session.tranId });
  assert.equal(succeededAttempt.status, "succeeded");
  assert.equal(succeededAttempt.verificationResult, "valid");
  assert.equal(succeededAttempt.failureCode, null);
  assert.equal(succeededAttempt.verificationAttempts, 1);

  const granted = await entitlements.find({ orderId: new ObjectId(order.id) }).toArray();
  assert.equal(granted.length, 1);
  assert.equal(granted[0].status, "active");
  assert.equal(granted[0].buyerUserId.toString(), buyer.user.id);
  assert.equal(granted[0].productId.toString(), kitB.id);
  assert.equal(
    (await products.findOne({ _id: new ObjectId(kitB.id) })).totalSales,
    salesBefore + 1,
  );

  // Validation always uses the server-side store credentials and normalized fields only.
  const validateCalls = ctx.gateway.calls.validate;
  assert.ok(validateCalls.length >= 6);
  const finalValidation = validateCalls.find((call) => call.valId === approval.val_id);
  assert.ok(finalValidation);
  assert.equal(finalValidation.storeId, "test-store");
  assert.equal(finalValidation.storePassword, "test-store-password");
  for (const call of validateCalls) {
    assert.equal(call.storeId, "test-store");
    assert.equal(call.storePassword, "test-store-password");
  }

  // API responses never expose raw gateway payloads, internal IDs, or credentials.
  const serialized = JSON.stringify(settled.body);
  for (const secret of [
    "test-store-password",
    "store_passwd",
    approval.val_id,
    approval.bank_tran_id,
    "gatewayTransactionId",
    "gatewayValidationId",
    "providerReference",
  ]) {
    assert.ok(!serialized.includes(secret), `order response leaked ${secret}`);
  }
});

test("validation outages stay retryable, and fail/cancel/IPN signals cannot downgrade paid orders", async () => {
  const buyer = await createBuyer(ctx, { name: "Toby Terminal" });
  const created = await buyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitA.id }] })
    .expect(201);
  const order = created.body.data;
  const salesBefore = (await products.findOne({ _id: new ObjectId(kitA.id) })).totalSales;

  const session = (await buyer.agent.post(`/api/v1/orders/${order.id}/pay`).expect(200)).body.data;
  const approval = ctx.gateway.approve({
    tranId: session.tranId,
    amountMinor: session.amountMinor,
    currency: session.currency,
  });

  // Validation API outage: no settlement, no failed attempt, and the session stays reusable.
  ctx.gateway.failValidations = true;
  let response;
  try {
    response = await postForm("/api/v1/payments/sslcommerz/callback/success", {
      tran_id: session.tranId,
      val_id: approval.val_id,
      status: "VALID",
    }).expect(303);
  } finally {
    ctx.gateway.failValidations = false;
  }
  assert.match(response.headers.location, /\/checkout\/failed\?/);
  assert.match(response.headers.location, /reason=verification_unavailable/);
  assert.equal((await orders.findOne({ _id: new ObjectId(order.id) })).status, "pending_payment");
  assert.equal((await payments.findOne({ orderId: new ObjectId(order.id) })).status, "processing");
  const outageAttempt = await attempts.findOne({ tranId: session.tranId });
  assert.equal(outageAttempt.status, "pending");
  assert.equal(outageAttempt.verificationResult, "unavailable");
  assert.equal(outageAttempt.failureCode, "gateway_unavailable");
  assert.equal(outageAttempt.verificationAttempts, 1);
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(order.id) }), 0);

  // Retrying the callback once the validator recovers settles the same session.
  response = await postForm("/api/v1/payments/sslcommerz/callback/success", {
    tran_id: session.tranId,
    val_id: approval.val_id,
    status: "VALID",
  }).expect(303);
  assert.equal(
    response.headers.location,
    `http://localhost:3000/checkout/success?orderId=${order.id}`,
  );
  assert.equal((await orders.findOne({ _id: new ObjectId(order.id) })).status, "paid");
  assert.equal((await payments.findOne({ orderId: new ObjectId(order.id) })).status, "succeeded");
  const recoveredAttempt = await attempts.findOne({ tranId: session.tranId });
  assert.equal(recoveredAttempt.status, "succeeded");
  assert.equal(recoveredAttempt.verificationResult, "valid");
  assert.equal(recoveredAttempt.verificationAttempts, 2);
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(order.id) }), 1);
  assert.equal(
    (await products.findOne({ _id: new ObjectId(kitA.id) })).totalSales,
    salesBefore + 1,
  );

  // Late fail/cancel callbacks and failing IPNs never downgrade a verified paid order.
  for (const path of [
    "/api/v1/payments/sslcommerz/callback/fail",
    "/api/v1/payments/sslcommerz/callback/cancel",
  ]) {
    const late = await postForm(path, { tran_id: session.tranId, status: "FAILED" }).expect(303);
    assert.equal(
      late.headers.location,
      `http://localhost:3000/checkout/success?orderId=${order.id}`,
    );
  }
  const lateIpn = await postForm("/api/v1/payments/sslcommerz/ipn", {
    tran_id: session.tranId,
    status: "FAILED",
  }).expect(200);
  assert.deepEqual(lateIpn.body, { received: true });
  assert.equal((await orders.findOne({ _id: new ObjectId(order.id) })).status, "paid");
  assert.equal((await payments.findOne({ orderId: new ObjectId(order.id) })).status, "succeeded");
  assert.equal((await attempts.findOne({ tranId: session.tranId })).status, "succeeded");
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(order.id) }), 1);
  assert.equal(
    (await products.findOne({ _id: new ObjectId(kitA.id) })).totalSales,
    salesBefore + 1,
  );

  // A second order exercises failing/cancelling IPNs followed by a verified IPN settlement.
  const secondCreated = await buyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitB.id }] })
    .expect(201);
  const secondOrder = secondCreated.body.data;
  const ipnBuyerSalesBefore = (await products.findOne({ _id: new ObjectId(kitB.id) })).totalSales;

  const ipnFailSession = (
    await buyer.agent.post(`/api/v1/orders/${secondOrder.id}/pay`).expect(200)
  ).body.data;
  const failIpn = await postForm("/api/v1/payments/sslcommerz/ipn", {
    tran_id: ipnFailSession.tranId,
    status: "FAILED",
  }).expect(200);
  assert.deepEqual(failIpn.body, { received: true });
  await assertFailedAttempt({
    orderId: secondOrder.id,
    tranId: ipnFailSession.tranId,
    paymentFailureCode: "gateway_failed",
    attemptFailureCode: "gateway_failed",
    verificationResult: "not_checked",
  });

  const ipnCancelSession = (
    await buyer.agent.post(`/api/v1/orders/${secondOrder.id}/pay`).expect(200)
  ).body.data;
  assert.notEqual(ipnCancelSession.tranId, ipnFailSession.tranId);
  const cancelIpn = await postForm("/api/v1/payments/sslcommerz/ipn", {
    tran_id: ipnCancelSession.tranId,
    status: "CANCELLED",
  }).expect(200);
  assert.deepEqual(cancelIpn.body, { received: true });
  const cancelledAttempt = await attempts.findOne({ tranId: ipnCancelSession.tranId });
  assert.equal(cancelledAttempt.status, "cancelled");
  assert.equal(cancelledAttempt.verificationResult, "not_checked");
  assert.equal(cancelledAttempt.failureCode, "gateway_cancelled");
  const cancelledPayment = await payments.findOne({ orderId: new ObjectId(secondOrder.id) });
  assert.equal(cancelledPayment.status, "failed");
  assert.equal(cancelledPayment.failureCode, "gateway_cancelled");
  assert.equal(
    (await orders.findOne({ _id: new ObjectId(secondOrder.id) })).status,
    "pending_payment",
  );

  const ipnSuccessSession = (
    await buyer.agent.post(`/api/v1/orders/${secondOrder.id}/pay`).expect(200)
  ).body.data;
  const ipnApproval = ctx.gateway.approve({
    tranId: ipnSuccessSession.tranId,
    amountMinor: ipnSuccessSession.amountMinor,
    currency: ipnSuccessSession.currency,
  });
  const successIpn = await postForm("/api/v1/payments/sslcommerz/ipn", {
    tran_id: ipnSuccessSession.tranId,
    val_id: ipnApproval.val_id,
    status: "VALID",
  }).expect(200);
  assert.deepEqual(successIpn.body, { received: true });
  assert.equal((await orders.findOne({ _id: new ObjectId(secondOrder.id) })).status, "paid");
  assert.equal(
    (await payments.findOne({ orderId: new ObjectId(secondOrder.id) })).status,
    "succeeded",
  );
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(secondOrder.id) }), 1);

  // Browser replay of the IPN-settled session is an idempotent success with no double sale.
  const replay = await postForm("/api/v1/payments/sslcommerz/callback/success", {
    tran_id: ipnSuccessSession.tranId,
    val_id: ipnApproval.val_id,
    status: "VALID",
  }).expect(303);
  assert.equal(
    replay.headers.location,
    `http://localhost:3000/checkout/success?orderId=${secondOrder.id}`,
  );
  assert.equal(await entitlements.countDocuments({ orderId: new ObjectId(secondOrder.id) }), 1);
  assert.equal(
    (await products.findOne({ _id: new ObjectId(kitB.id) })).totalSales,
    ipnBuyerSalesBefore + 1,
  );
  const replayAttempt = await attempts.findOne({ tranId: ipnSuccessSession.tranId });
  assert.equal(replayAttempt.status, "succeeded");
  assert.equal(replayAttempt.verificationResult, "valid");
});

test("downloads require a verified paid order, an active entitlement, matching product file, and buyer ownership", async () => {
  const buyerOne = await createBuyer(ctx, { name: "Dana Download" });
  const buyerTwo = await createBuyer(ctx, { name: "Drew Download" });
  const orderResponse = await buyerOne.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitA.id }] })
    .expect(201);
  const order = orderResponse.body.data;

  const kitAFile = await productFiles.findOne({
    productId: new ObjectId(kitA.id),
    extension: "pdf",
  });
  const kitBFile = await productFiles.findOne({
    productId: new ObjectId(kitB.id),
    extension: "pdf",
  });
  assert.ok(kitAFile);
  assert.ok(kitBFile);

  const downloadPath = `/api/v1/buyer/downloads/${order.id}/${kitA.id}/${kitAFile._id}`;

  // Pending (unpaid) orders grant nothing, even to the owner.
  const unpaid = await buyerOne.agent.get(downloadPath);
  assert.equal(unpaid.status, 404);
  assert.equal(unpaid.body.error.code, "DOWNLOAD_NOT_AVAILABLE");
  assert.equal((await dashboardDownloads(buyerOne.agent)).items.length, 0);

  // Other buyers, anonymous users, sellers, and admins cannot use the buyer download route.
  assert.equal((await buyerTwo.agent.get(downloadPath)).status, 404);
  await freshAgent(ctx.app).get(downloadPath).expect(401);
  await seller.agent.get(downloadPath).expect(403);
  await admin.agent.get(downloadPath).expect(403);

  // Verified payment creates the entitlement and unlocks exactly the purchased files.
  await payExistingOrder(ctx, buyerOne.agent, order);
  const downloads = await dashboardDownloads(buyerOne.agent);
  assert.equal(downloads.availableFiles, 1);
  assert.equal(downloads.items.length, 1);
  assert.equal(downloads.items[0].orderId, order.id);
  assert.equal(downloads.items[0].productId, kitA.id);
  assert.equal(downloads.items[0].fileId, kitAFile._id.toString());
  assert.equal(downloads.items[0].downloadUrl, downloadPath);

  const file = await getBinary(buyerOne.agent, downloadPath);
  assert.equal(file.status, 200);
  assert.equal(Buffer.compare(file.body, PDF_BYTES), 0);
  assert.equal(file.headers["content-type"], "application/pdf");

  // The same URL remains unavailable to everyone else after purchase.
  assert.equal((await buyerTwo.agent.get(downloadPath)).status, 404);
  assert.equal((await seller.agent.get(downloadPath)).status, 403);
  await buyerOne.agent.get("/api/v1/buyer/downloads/not-an-id/also-bad/nope").expect(422);

  // The file must belong to the product recorded on the order.
  const wrongFile = await buyerOne.agent.get(
    `/api/v1/buyer/downloads/${order.id}/${kitA.id}/${kitBFile._id}`,
  );
  assert.equal(wrongFile.status, 404);
  assert.equal(wrongFile.body.error.code, "DOWNLOAD_NOT_AVAILABLE");
  const wrongProduct = await buyerOne.agent.get(
    `/api/v1/buyer/downloads/${order.id}/${kitB.id}/${kitAFile._id}`,
  );
  assert.equal(wrongProduct.status, 404);
  assert.equal(wrongProduct.body.error.code, "DOWNLOAD_NOT_AVAILABLE");

  // Revoking the entitlement locks the download even while the order stays paid.
  await entitlements.updateOne(
    { orderId: new ObjectId(order.id), productId: new ObjectId(kitA.id) },
    { $set: { status: "revoked", revokedAt: new Date() } },
  );
  const revoked = await buyerOne.agent.get(downloadPath);
  assert.equal(revoked.status, 404);
  assert.equal(revoked.body.error.code, "DOWNLOAD_NOT_AVAILABLE");
  assert.equal((await dashboardDownloads(buyerOne.agent)).items.length, 0);
  await entitlements.updateOne(
    { orderId: new ObjectId(order.id), productId: new ObjectId(kitA.id) },
    { $set: { status: "active", revokedAt: null } },
  );
  assert.equal((await buyerOne.agent.get(downloadPath)).status, 200);

  // An active entitlement alone is not enough if the order is not paid.
  await orders.updateOne({ _id: new ObjectId(order.id) }, { $set: { status: "cancelled" } });
  const unpaidOrder = await buyerOne.agent.get(downloadPath);
  assert.equal(unpaidOrder.status, 404);
  assert.equal((await dashboardDownloads(buyerOne.agent)).items.length, 0);
  await orders.updateOne({ _id: new ObjectId(order.id) }, { $set: { status: "paid" } });

  // A missing entitlement locks the download even when order and file are valid.
  await entitlements.deleteOne({
    orderId: new ObjectId(order.id),
    productId: new ObjectId(kitA.id),
  });
  const missingEntitlement = await buyerOne.agent.get(downloadPath);
  assert.equal(missingEntitlement.status, 404);
  assert.equal(missingEntitlement.body.error.code, "DOWNLOAD_NOT_AVAILABLE");

  // A processing payment alone never creates an entitlement or a download.
  const secondOrder = (
    await buyerOne.agent
      .post("/api/v1/orders")
      .send({ items: [{ productId: kitA.id }] })
      .expect(201)
  ).body.data;
  await buyerOne.agent.post(`/api/v1/orders/${secondOrder.id}/pay`).expect(200);
  const processingPath = `/api/v1/buyer/downloads/${secondOrder.id}/${kitA.id}/${kitAFile._id}`;
  const processing = await buyerOne.agent.get(processingPath);
  assert.equal(processing.status, 404);
  assert.equal(processing.body.error.code, "DOWNLOAD_NOT_AVAILABLE");
  assert.equal((await dashboardDownloads(buyerOne.agent)).items.length, 0);
});

test("discount claims are atomic, released when an order is cancelled, and never double-released", async () => {
  const buyer = await createBuyer(ctx, { name: "Olive Once" });
  const onceBefore = await discounts.findOne({ code: "ONCE5" });

  // Quotes never consume a limited redemption.
  const quote = await buyer.agent
    .post("/api/v1/checkout/quote")
    .send({ items: [{ productId: kitA.id }], discountCode: "once5" })
    .expect(200);
  assert.equal(quote.body.data.subtotalMinor, 2500);
  assert.equal(quote.body.data.discountMinor, 500);
  assert.equal(quote.body.data.totalMinor, 2000);
  assert.deepEqual(quote.body.data.items[0], {
    productId: kitA.id,
    sellerId: seller.user.id,
    title: kitA.title,
    slug: kitA.slug,
    priceMinor: 2500,
    quantity: 1,
    subtotalMinor: 2000,
    discountMinor: 500,
    licenseType: "personal",
  });
  assert.equal((await discounts.findOne({ code: "ONCE5" })).redemptionCount, 0);

  const first = await buyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitA.id }], discountCode: "ONCE5" })
    .expect(201);
  const firstOrder = first.body.data;
  assert.equal(firstOrder.subtotalMinor, 2500);
  assert.equal(firstOrder.discountMinor, 500);
  assert.equal(firstOrder.discountCode, "ONCE5");
  assert.equal(firstOrder.totalMinor, 2000);
  assert.equal(firstOrder.payment.amountMinor, 2000);
  assert.equal(firstOrder.items[0].commissionMinor, 200);
  assert.equal(firstOrder.items[0].sellerEarningsMinor, 1800);
  assert.equal((await discounts.findOne({ code: "ONCE5" })).redemptionCount, 1);

  // The redemption limit blocks a second order while the first is still open.
  const blocked = await buyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitA.id }], discountCode: "ONCE5" });
  assert.equal(blocked.status, 422);
  assert.equal(blocked.body.error.code, "DISCOUNT_NOT_APPLICABLE");
  assert.equal(await orders.countDocuments({ buyerUserId: new ObjectId(buyer.user.id) }), 1);

  // Cancelling releases the claim and expires the pending payment.
  const cancelled = await buyer.agent.post(`/api/v1/orders/${firstOrder.id}/cancel`).expect(200);
  assert.equal(cancelled.body.data.status, "cancelled");
  assert.equal(cancelled.body.data.payment.status, "expired");
  assert.equal(cancelled.body.data.payment.failureCode, "order_cancelled");
  assert.equal((await discounts.findOne({ code: "ONCE5" })).redemptionCount, 0);

  // A repeated cancel is rejected and never decrements the counter below its claimed value.
  const second = await buyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: kitA.id }], discountCode: "ONCE5" })
    .expect(201);
  assert.equal((await discounts.findOne({ code: "ONCE5" })).redemptionCount, 1);
  const repeatCancel = await buyer.agent.post(`/api/v1/orders/${firstOrder.id}/cancel`);
  assert.equal(repeatCancel.status, 409);
  assert.equal(repeatCancel.body.error.code, "ORDER_STATE_CONFLICT");
  assert.equal((await discounts.findOne({ code: "ONCE5" })).redemptionCount, 1);
  assert.notEqual(second.body.data.id, firstOrder.id);
  assert.ok(onceBefore);

  // Orders denied for a non-discount reason never leave a dangling redemption.
  const thirdBuyer = await createBuyer(ctx, { name: "Nora NoClaim" });
  const unavailable = await thirdBuyer.agent
    .post("/api/v1/orders")
    .send({ items: [{ productId: draftKit.id }], discountCode: "WELCOME10" });
  assert.equal(unavailable.status, 422);
  assert.equal(unavailable.body.error.code, "PRODUCT_NOT_AVAILABLE");
  assert.equal(await orders.countDocuments({ buyerUserId: new ObjectId(thirdBuyer.user.id) }), 0);
});
