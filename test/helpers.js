import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import supertest from "supertest";

export const DEFAULT_PASSWORD = "PixelPass1";

function minorToMajor(amountMinor) {
  const whole = Math.floor(amountMinor / 100);
  const fraction = String(amountMinor % 100).padStart(2, "0");
  return `${whole}.${fraction}`;
}

/**
 * Minimal local stand-in for the SSLCommerz hosted-checkout and validation APIs.
 * Tests register the validation response the gateway should return for a val_id.
 */
export async function startFakeGateway() {
  let counter = 0;
  const validations = new Map();
  const calls = { initiate: [], validate: [] };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/gwprocess/v4/api.php") {
      if (gateway.failInitiations) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "gateway_unavailable" }));
        return;
      }
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
      }
      const params = new URLSearchParams(raw);
      const tranId = params.get("tran_id") ?? "";
      calls.initiate.push({ tranId, params: Object.fromEntries(params.entries()) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "SUCCESS",
          GatewayPageURL: `${gateway.baseUrl}/checkout/${encodeURIComponent(tranId)}`,
          sessionkey: `session_${tranId}`,
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/validator/api/validationserverAPI.php") {
      if (gateway.failValidations) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "validation_unavailable" }));
        return;
      }
      const valId = url.searchParams.get("val_id") ?? "";
      calls.validate.push({
        valId,
        storeId: url.searchParams.get("store_id"),
        storePassword: url.searchParams.get("store_passwd"),
      });
      const record = validations.get(valId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(record ?? { status: "INVALID_TRANSACTION", tran_id: "", val_id: valId }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const gateway = {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    validations,
    // Toggle to simulate gateway/validation outages during tests.
    failInitiations: false,
    failValidations: false,
    /** Registers a VALID validation response for valId and returns the expected callback fields. */
    approve({ tranId, amountMinor, currency = "USD", valId = null, status = "VALID" }) {
      counter += 1;
      const resolvedValId = valId ?? `val_${counter}_${Date.now().toString(36)}`;
      const record = {
        status,
        tran_id: tranId,
        val_id: resolvedValId,
        amount: minorToMajor(amountMinor),
        currency,
        bank_tran_id: `BANK${counter}${Date.now().toString(36).toUpperCase()}`,
      };
      validations.set(resolvedValId, record);
      return record;
    },
    register(record) {
      validations.set(record.val_id, record);
      return record;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };

  return gateway;
}

/**
 * Minimal OpenAI-compatible chat-completions endpoint for testing the AI provider.
 * `handler(requestBody)` returns the assistant message content (string) or a
 * control object: `{ content, delayMs }` (slow reply), `{ status, body, delayMs }`
 * (custom HTTP response) or `{ hangMs }` (never answers before the client times out).
 */
export async function startFakeAi(handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/chat/completions") {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
      }
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      calls.push({ body, authorization: req.headers.authorization ?? null });
      let result;
      try {
        result = await handler(body);
      } catch {
        result = { status: 500, body: { error: "handler_failed" } };
      }
      const control =
        result !== null && typeof result === "object" && !Array.isArray(result) ? result : null;
      const delayMs = Number(control?.delayMs ?? control?.hangMs ?? 0);
      if (control?.hangMs) {
        await new Promise((resolve) => setTimeout(resolve, control.hangMs));
      } else if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (res.destroyed || res.writableEnded) {
        return;
      }
      const status = control?.status ?? 200;
      if (status !== 200) {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(control.body ?? { error: "provider_error" }));
        return;
      }
      const content = control ? (control.content ?? "") : String(result ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl_test",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

// 1x1 transparent PNG — smallest valid preview image accepted by the upload validator.
export const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
export const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1");
export const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

export async function createTestContext({ env = {} } = {}) {
  // Windows CI can take longer than the library's 10s default to launch mongod
  // under load; give the test-only in-memory server a generous startup window.
  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.28" },
    instance: { launchTimeout: 60_000 },
  });
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-test-uploads-"));
  const gateway = await startFakeGateway();

  process.env.NODE_ENV = "test";
  process.env.LOG_LEVEL = "silent";
  process.env.MONGODB_URI = mongo.getUri();
  process.env.MONGODB_DB_NAME = "pixelmart_test";
  process.env.BETTER_AUTH_SECRET = "test-only-auth-secret-with-more-than-32-chars-000";
  process.env.CLIENT_ORIGIN = "http://localhost:3000";
  process.env.CLIENT_URL = "http://localhost:3000";
  process.env.SERVER_URL = "http://localhost:4000";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.PLATFORM_CURRENCY = "USD";
  process.env.UPLOAD_DIR = uploadDir;
  process.env.STORAGE_DRIVER = "local";
  delete process.env.IMGBB_API_KEY;
  delete process.env.IMGBB_BASE_URL;
  delete process.env.IMGBB_TIMEOUT_MS;
  process.env.SSLCOMMERZ_STORE_ID = "test-store";
  process.env.SSLCOMMERZ_STORE_PASSWORD = "test-store-password";
  process.env.SSLCOMMERZ_IS_LIVE = "false";
  process.env.SSLCOMMERZ_BASE_URL = gateway.baseUrl;
  process.env.AI_PROVIDER = "heuristic";
  delete process.env.AI_API_KEY;
  delete process.env.AI_BASE_URL;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.CATALOG_RATE_LIMIT_MAX;
  delete process.env.CHECKOUT_RATE_LIMIT_MAX;
  delete process.env.AI_RATE_LIMIT_MAX;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = String(value);
    }
  }

  const [
    { default: app },
    database,
    { initializeDatabase },
    { closeDatabase, getCollection },
    { resetAuth },
    { COLLECTIONS },
  ] = await Promise.all([
    import("../src/app.js"),
    import("../src/config/database.js"),
    import("../src/db/setup.js"),
    import("../src/config/database.js"),
    import("../src/lib/auth.js"),
    import("../src/db/collections.js"),
  ]);

  await database.connectToDatabase();
  await initializeDatabase();

  return {
    app,
    mongo,
    database,
    resetAuth,
    uploadDir,
    gateway,
    collections: {
      get: (name) => getCollection(COLLECTIONS[name]),
      names: COLLECTIONS,
    },
    teardown: async () => {
      await closeDatabase();
      await mongo.stop();
      await gateway.close();
      await rm(uploadDir, { recursive: true, force: true });
    },
  };
}

/**
 * Creates a server-priced order through the public API and initiates an
 * SSLCommerz session. Returns the order plus the pay session response.
 */
export async function createPayableOrder(
  buyerAgent,
  { productId, quantity = 1, discountCode, items },
) {
  const body = { items: items ?? [{ productId, quantity }] };
  if (discountCode !== undefined) {
    body.discountCode = discountCode;
  }
  const created = await buyerAgent.post("/api/v1/orders").send(body).expect(201);
  const order = created.body.data;
  const pay = await buyerAgent.post(`/api/v1/orders/${order.id}/pay`).expect(200);
  return { order, session: pay.body.data };
}

/** Starts an SSLCommerz session for an existing API order and completes verification through the fake gateway. */
export async function payExistingOrder(ctx, buyerAgent, order, { outcome = "success" } = {}) {
  const pay = await buyerAgent.post(`/api/v1/orders/${order.id}/pay`).expect(200);
  const session = pay.body.data;
  await completePayment(ctx, buyerAgent, { order, session, outcome });
  return session;
}

/**
 * Drives the full hosted-payment flow through the fake gateway: approves the
 * session, posts the success callback (or fail/cancel), returning callback body.
 */
export async function completePayment(ctx, buyerAgent, { order, session, outcome = "success" }) {
  const record = ctx.gateway.approve({
    tranId: session.tranId,
    amountMinor: session.amountMinor,
    currency: session.currency,
  });

  if (outcome === "success") {
    const callback = await freshAgent(ctx.app)
      .post("/api/v1/payments/sslcommerz/callback/success")
      .type("form")
      .send({ tran_id: session.tranId, val_id: record.val_id, status: record.status })
      .expect(303);
    if (
      !String(callback.headers.location ?? "").includes(`/checkout/success?orderId=${order.id}`)
    ) {
      throw new Error(`Unexpected payment callback redirect: ${callback.headers.location}`);
    }
    return record;
  }

  const path = outcome === "fail" ? "fail" : "cancel";
  await freshAgent(ctx.app)
    .post(`/api/v1/payments/sslcommerz/callback/${path}`)
    .type("form")
    .send({ tran_id: session.tranId, status: outcome === "fail" ? "FAILED" : "CANCELLED" })
    .expect(303);
  return record;
}

/** Buyer buys a product end-to-end (paid order + active entitlement). */
export async function purchaseProduct(ctx, buyerAgent, { productId, quantity = 1, discountCode }) {
  const { order, session } = await createPayableOrder(buyerAgent, {
    productId,
    quantity,
    discountCode,
  });
  await completePayment(ctx, buyerAgent, { order, session });
  return order;
}

/** Enforces a limit on helper-created agents' request counts in rate-limit tests. */
export function agentWithBearer(app, token) {
  const agent = supertest.agent(app);
  agent.set("Authorization", `Bearer ${token}`);
  agent.set("Cookie", "");
  return agent;
}

export function freshAgent(app) {
  return supertest.agent(app);
}

export async function signUp(app, { name, email, password = DEFAULT_PASSWORD }) {
  const agent = freshAgent(app);
  const response = await agent
    .post("/api/auth/sign-up/email")
    .send({ name, email, password })
    .expect(200);

  return { agent, user: response.body.user, password, response };
}

export async function signIn(app, { email, password = DEFAULT_PASSWORD }) {
  const agent = freshAgent(app);
  const response = await agent.post("/api/auth/sign-in/email").send({ email, password });
  return { agent, response, user: response.body.user };
}

let counter = 0;

export function uniqueEmail(prefix) {
  counter += 1;
  return `${prefix}-${Date.now()}-${counter}@example.com`;
}

export async function createBuyer(ctx, { name = "Bea Buyer" } = {}) {
  return signUp(ctx.app, { name, email: uniqueEmail("buyer") });
}

export async function makeAdmin(ctx, userId) {
  const { ObjectId } = await import("mongodb");
  await ctx.collections
    .get("users")
    .updateOne({ _id: new ObjectId(userId) }, { $set: { role: "admin" } });
}

export async function createAdmin(ctx) {
  const { agent, user } = await signUp(ctx.app, {
    name: "Ada Admin",
    email: uniqueEmail("admin"),
  });
  await makeAdmin(ctx, user.id);
  return { agent, user };
}

/** Creates a buyer, submits a pending seller application, and returns both. */
export async function createPendingSeller(
  ctx,
  { name, storeName, description = "A store for digital goods." },
) {
  const { agent, user } = await signUp(ctx.app, {
    name,
    email: uniqueEmail("seller"),
  });

  const created = await agent
    .post("/api/v1/seller-applications")
    .send({ storeName, description })
    .expect(201);

  return { agent, user, application: created.body.data };
}

/** Buyer applies, admin approves; the same session now has the seller role. */
export async function createApprovedSeller(
  ctx,
  adminAgent,
  { name, storeName, description = "A store for digital goods." },
) {
  const pending = await createPendingSeller(ctx, { name, storeName, description });

  const approved = await adminAgent
    .post(`/api/v1/seller-applications/${pending.application.id}/review`)
    .send({ decision: "approve" })
    .expect(200);

  return { agent: pending.agent, user: pending.user, application: approved.body.data };
}

export async function createCategory(adminAgent, { name, slug, description = "", sortOrder = 0 }) {
  const response = await adminAgent
    .post("/api/v1/categories")
    .send({ name, slug, description, sortOrder })
    .expect(201);

  return response.body.data;
}

export function uploadImage(
  agent,
  productId,
  { name = "cover.png", bytes = PNG_BYTES, contentType = "image/png" } = {},
) {
  return agent
    .post(`/api/v1/products/manage/${productId}/images`)
    .set("X-File-Name", encodeURIComponent(name))
    .set("Content-Type", contentType)
    .send(bytes);
}

export function uploadFile(
  agent,
  productId,
  { name = "guide.pdf", bytes = PDF_BYTES, contentType = "application/pdf" } = {},
) {
  return agent
    .post(`/api/v1/products/manage/${productId}/files`)
    .set("X-File-Name", encodeURIComponent(name))
    .set("Content-Type", contentType)
    .send(bytes);
}

export async function createDraftProduct(
  sellerAgent,
  {
    categoryId,
    title,
    slug,
    summary = "A carefully crafted digital product for modern makers.",
    description = "A complete digital product with source files and a practical guide for getting started.",
    tags = [],
    priceMinor,
    licenseType = "personal",
  },
) {
  const payload = {
    categoryId,
    title,
    summary,
    description,
    tags,
    priceMinor,
    licenseType,
  };
  if (slug !== undefined) {
    payload.slug = slug;
  }

  const created = await sellerAgent.post("/api/v1/products").send(payload).expect(201);
  return created.body.data;
}

export async function createApprovedProduct(
  ctx,
  adminAgent,
  sellerAgent,
  {
    categoryId,
    title,
    slug,
    summary,
    description,
    tags = [],
    priceMinor,
    licenseType = "personal",
    featured = false,
    imageName = "cover.png",
    fileName = "guide.pdf",
  },
) {
  const product = await createDraftProduct(sellerAgent, {
    categoryId,
    title,
    slug,
    summary,
    description,
    tags,
    priceMinor,
    licenseType,
  });

  await uploadImage(sellerAgent, product.id, { name: imageName }).expect(201);
  await uploadFile(sellerAgent, product.id, { name: fileName }).expect(201);
  await sellerAgent.post(`/api/v1/products/${product.id}/submit`).expect(200);

  const reviewed = await adminAgent
    .post(`/api/v1/products/${product.id}/review`)
    .send({ decision: "approve", revision: product.revision, featured })
    .expect(200);

  return reviewed.body.data;
}
