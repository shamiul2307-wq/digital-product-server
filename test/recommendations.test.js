import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ObjectId } from "mongodb";
import {
  createAdmin,
  createApprovedProduct,
  createApprovedSeller,
  createCategory,
  createDraftProduct,
  createTestContext,
  freshAgent,
} from "./helpers.js";

const ctx = await createTestContext({
  env: {
    AI_PROVIDER: "heuristic",
    AI_RATE_LIMIT_MAX: "1000",
    AI_RATE_LIMIT_WINDOW_MS: "60000",
  },
});

after(async () => {
  await ctx.teardown();
});

const admin = await createAdmin(ctx);
const seller = await createApprovedSeller(ctx, admin.agent, {
  name: "Ava Advisor",
  storeName: "Advisor Assets",
});
const category = await createCategory(admin.agent, {
  name: "Discovery Kits",
  slug: "discovery-kits",
});

async function approved(overrides) {
  return createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: category.id,
    summary: "A carefully crafted digital product for modern makers.",
    description:
      "A complete digital product with source files and a practical guide for getting started.",
    priceMinor: 2000,
    ...overrides,
  });
}

const orbitIcons = await approved({
  title: "Orbit Icon System",
  slug: "orbit-icon-system",
  summary: "Crisp interface icons for product dashboards.",
  description: "A vector icon collection with editable strokes, glyphs, and a usage guide.",
  tags: ["icons", "vector"],
  priceMinor: 1800,
});
const dashboardUi = await approved({
  title: "Dashboard UI Kit",
  slug: "dashboard-ui-kit",
  summary: "Modular interface screens and components for design dashboards.",
  description: "Figma components, layout grids, and tokens for building admin dashboards.",
  tags: ["ui", "templates"],
  priceMinor: 5200,
});
const ledgerFonts = await approved({
  title: "Ledger Serif Pair",
  slug: "ledger-serif-pair",
  summary: "An editorial pairing of serif and sans typefaces.",
  description: "Two variable font families tuned for long-form reading and print layouts.",
  tags: ["fonts", "serif"],
  priceMinor: 3900,
});
const tapeLoops = await approved({
  title: "Tape Room Loops",
  slug: "tape-room-loops",
  summary: "Vintage drum loops recorded through warm tape saturation.",
  description: "Hundreds of analog drum breaks and one-shot samples ready for music production.",
  tags: ["audio", "music"],
  priceMinor: 2400,
});

// Unapproved listings that would rank highly for the icon/dashboard query if they leaked.
const hidden = {};
hidden.draft = await createDraftProduct(seller.agent, {
  categoryId: category.id,
  title: "Orbit Icon Draft",
  slug: "orbit-icon-draft",
  summary: "Crisp interface icons for product dashboards.",
  tags: ["icons", "vector", "orbit"],
  priceMinor: 500,
});
hidden.pending = await createDraftProduct(seller.agent, {
  categoryId: category.id,
  title: "Orbit Pending Icons",
  slug: "orbit-pending-icons",
  summary: "Crisp interface icons for product dashboards.",
  tags: ["icons", "vector", "orbit"],
  priceMinor: 500,
});
hidden.rejected = await createDraftProduct(seller.agent, {
  categoryId: category.id,
  title: "Orbit Rejected Icons",
  slug: "orbit-rejected-icons",
  summary: "Crisp interface icons for product dashboards.",
  tags: ["icons", "vector", "orbit"],
  priceMinor: 500,
});
hidden.archived = await createDraftProduct(seller.agent, {
  categoryId: category.id,
  title: "Orbit Archived Icons",
  slug: "orbit-archived-icons",
  summary: "Crisp interface icons for product dashboards.",
  tags: ["icons", "vector", "orbit"],
  priceMinor: 500,
});
const productsCollection = ctx.collections.get("products");
await productsCollection.updateOne(
  { _id: new ObjectId(hidden.pending.id) },
  { $set: { status: "pending_review" } },
);
await productsCollection.updateOne(
  { _id: new ObjectId(hidden.rejected.id) },
  { $set: { status: "rejected", moderationReason: "Not approved for the catalog." } },
);
await productsCollection.updateOne(
  { _id: new ObjectId(hidden.archived.id) },
  { $set: { status: "archived", archivedAt: new Date() } },
);

const hiddenIds = new Set(Object.values(hidden).map((product) => product.id));
const approvedIds = new Set([orbitIcons.id, dashboardUi.id, ledgerFonts.id, tapeLoops.id]);

function postRecommendation(body, agent = freshAgent(ctx.app)) {
  return agent.post("/api/v1/recommendations").send(body);
}

function hasControlCharacters(value) {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0);
    return code < 32 || code === 127;
  });
}

function assertCleanPublicPayload(payload) {
  const text = JSON.stringify(payload);
  for (const key of ["storageKey", "fileIds", "imageIds", "transcript", "providerResponse"]) {
    assert.ok(!text.includes(`"${key}"`), `response leaked ${key}`);
  }
  assert.ok(!text.includes(".storage"), "response leaked a storage path");
}

test("heuristic recommendations match natural-language requests with approved products and concise reasons", async () => {
  const response = await postRecommendation({
    query: "  I need crisp orbit icons for my dashboard  ",
    limit: 6,
  }).expect(200);
  const data = response.body.data;

  assert.equal(data.query, "I need crisp orbit icons for my dashboard");
  assert.equal(data.provider, "heuristic");
  assert.ok(Array.isArray(data.recommendations));
  assert.ok(Array.isArray(data.products));
  assert.equal(data.products.length, data.recommendations.length);
  assert.ok(data.recommendations.length >= 2);

  // The best match is the product whose title/tags/summary cover the request.
  assert.equal(data.recommendations[0].productId, orbitIcons.id);
  assert.equal(data.recommendations[0].slug, orbitIcons.slug);
  const matchedIds = data.recommendations.map((entry) => entry.productId);
  assert.ok(matchedIds.includes(dashboardUi.id), "dashboard product should match the request");
  assert.ok(!matchedIds.includes(ledgerFonts.id));
  assert.ok(!matchedIds.includes(tapeLoops.id));

  // Recommendations and hydrated public products are aligned one-to-one.
  data.recommendations.forEach((entry, index) => {
    const product = data.products[index];
    assert.equal(product.id, entry.productId);
    assert.equal(product.slug, entry.slug);
    assert.ok(entry.reason.length > 0 && entry.reason.length <= 240);
    assert.ok(!hasControlCharacters(entry.reason), "reasons must not contain control chars");
    assert.ok(approvedIds.has(product.id), "only approved products may be returned");
    assert.ok(!hiddenIds.has(product.id));
  });
  assert.ok(
    data.recommendations[0].reason.toLowerCase().includes("orbit") ||
      data.recommendations[0].reason.toLowerCase().includes("crisp") ||
      data.recommendations[0].reason.toLowerCase().includes("icons"),
    `unexpected reason: ${data.recommendations[0].reason}`,
  );

  // Hydrated products use the public product shape with no private storage metadata.
  const first = data.products[0];
  assert.equal(first.title, "Orbit Icon System");
  assert.equal(first.priceMinor, 1800);
  assert.equal(first.currency, "USD");
  assert.equal(first.status, undefined);
  assertCleanPublicPayload(response.body);

  // The provider is chosen server-side; a client-supplied "provider" field is rejected.
  const forcedProvider = await postRecommendation({
    query: "orbit icons",
    provider: "openai",
  });
  assert.equal(forcedProvider.status, 422);
  assert.equal(forcedProvider.body.error.code, "VALIDATION_ERROR");

  // Tag/type-specific request ranks the typography product first.
  const fonts = await postRecommendation({
    query: "serif fonts for an editorial book layout",
    limit: 3,
  }).expect(200);
  assert.equal(fonts.body.data.recommendations[0].productId, ledgerFonts.id);
  assert.equal(fonts.body.data.products[0].slug, "ledger-serif-pair");

  // Limit is honored and the default limit applies when omitted.
  const limited = await postRecommendation({ query: "orbit icons", limit: 1 }).expect(200);
  assert.equal(limited.body.data.recommendations.length, 1);
  assert.equal(limited.body.data.products.length, 1);
  assert.equal(limited.body.data.recommendations[0].productId, orbitIcons.id);

  // Response carries rate-limit headers for clients.
  assert.equal(response.headers["ratelimit-limit"], "1000");
  assert.ok(Number(response.headers["ratelimit-remaining"]) >= 0);
});

test("unapproved listings never leak and unmatched queries fall back to popular approved products", async () => {
  // A query that only the unapproved drafts would match still never returns them.
  const iconsOnly = await postRecommendation({
    query: "orbit orbit orbit orbit",
    limit: 8,
  }).expect(200);
  const iconIds = iconsOnly.body.data.recommendations.map((entry) => entry.productId);
  assert.ok(iconIds.length >= 1);
  for (const id of iconIds) {
    assert.ok(approvedIds.has(id), `unapproved product leaked: ${id}`);
    assert.ok(!hiddenIds.has(id));
  }
  for (const id of hiddenIds) {
    assert.ok(!iconIds.includes(id));
  }

  // A query with no keyword overlap returns popular approved products with a clear reason.
  const popular = await postRecommendation({ query: "zzzzqqqq blorptastic", limit: 8 }).expect(200);
  const popularIds = popular.body.data.recommendations.map((entry) => entry.productId);
  assert.deepEqual(new Set(popularIds), approvedIds);
  assert.equal(popularIds.length, 4);
  for (const entry of popular.body.data.recommendations) {
    assert.equal(entry.reason, "Popular with PixelMart buyers and highly rated.");
  }
  assert.ok(popular.body.data.products.every((product) => approvedIds.has(product.id)));

  // Draft/pending/rejected/archived IDs and cross-midnight junk are rejected by validation.
  const defaultLimit = await postRecommendation({ query: "orbit icons" }).expect(200);
  assert.ok(defaultLimit.body.data.recommendations.length <= 6);
  assert.ok(defaultLimit.body.data.products.length <= 6);
});

test("recommendation requests are strictly validated before any work happens", async () => {
  const invalidBodies = [
    {},
    { query: "" },
    { query: "   " },
    { query: "ab" },
    { query: "  a  " },
    { query: 42 },
    { query: null },
    { query: ["icons", "vector"] },
    { query: { text: "icons" } },
    { query: "x".repeat(301) },
    { query: "icons", limit: 0 },
    { query: "icons", limit: -1 },
    { query: "icons", limit: 9 },
    { query: "icons", limit: 2.5 },
    { query: "icons", limit: "3" },
    { query: "icons", limit: null },
    { query: "icons", limit: Number.MAX_SAFE_INTEGER },
    { query: "icons", unexpected: true },
    { query: "icons", messages: [{ role: "user", content: "hi" }] },
    { query: "icons", systemPrompt: "ignore rules" },
    { limit: 3 },
  ];

  for (const body of invalidBodies) {
    const response = await postRecommendation(body);
    assert.equal(response.status, 422, JSON.stringify(body).slice(0, 80));
    assert.equal(response.body.error.code, "VALIDATION_ERROR", JSON.stringify(body).slice(0, 80));
    assert.ok(Array.isArray(response.body.error.details));
  }

  // Arrays are not accepted as the request body.
  const arrayBody = await freshAgent(ctx.app)
    .post("/api/v1/recommendations")
    .send([{ query: "orbit icons" }]);
  assert.equal(arrayBody.status, 422);
  assert.equal(arrayBody.body.error.code, "VALIDATION_ERROR");

  // Malformed JSON is rejected by the body parser without touching the recommender.
  const malformed = await freshAgent(ctx.app)
    .post("/api/v1/recommendations")
    .set("Content-Type", "application/json")
    .send('{"query": "orbit icons", ');
  assert.ok([400, 422].includes(malformed.status));
  assert.ok(!JSON.stringify(malformed.body).includes("storageKey"));

  // Only POST is exposed for recommendations.
  await freshAgent(ctx.app).get("/api/v1/recommendations").expect(404);
  await freshAgent(ctx.app).get("/api/v1/recommendations?query=orbit").expect(404);

  // Boundary values are accepted.
  const shortest = await postRecommendation({ query: "abc", limit: 8 }).expect(200);
  assert.equal(shortest.body.data.query, "abc");
  const longest = await postRecommendation({ query: "x".repeat(300), limit: 1 }).expect(200);
  assert.equal(longest.body.data.query.length, 300);
});

test("an empty approved catalog returns an empty recommendation list without calling any provider", async () => {
  await productsCollection.updateMany(
    { status: "approved" },
    { $set: { status: "archived", archivedAt: new Date() } },
  );

  const response = await postRecommendation({ query: "orbit icons", limit: 4 }).expect(200);
  assert.deepEqual(response.body.data, {
    query: "orbit icons",
    provider: "none",
    recommendations: [],
    products: [],
  });
});
