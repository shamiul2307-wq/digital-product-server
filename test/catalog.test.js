import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ObjectId } from "mongodb";
import {
  ZIP_BYTES,
  createAdmin,
  createApprovedProduct,
  createApprovedSeller,
  createBuyer,
  createCategory,
  createDraftProduct,
  createTestContext,
  freshAgent,
  uploadFile,
} from "./helpers.js";

const ctx = await createTestContext({
  env: { CATALOG_RATE_LIMIT_MAX: "1000", CATALOG_RATE_LIMIT_WINDOW_MS: "60000" },
});

after(async () => {
  await ctx.teardown();
});

const admin = await createAdmin(ctx);
const seller = await createApprovedSeller(ctx, admin.agent, {
  name: "Nora Novel",
  storeName: "Novel Niche",
});
const modernCategory = await createCategory(admin.agent, {
  name: "Modern Kits",
  slug: "modern-kits",
});
const classicCategory = await createCategory(admin.agent, {
  name: "Classic Type",
  slug: "classic-type",
});

async function buildProduct(overrides) {
  return createApprovedProduct(ctx, admin.agent, seller.agent, {
    categoryId: modernCategory.id,
    summary: "A carefully crafted digital product for modern makers.",
    description:
      "A complete digital product with source files and a practical guide for getting started.",
    priceMinor: 1000,
    ...overrides,
  });
}

const nebula = await buildProduct({
  title: "Nebula Icon Pack",
  slug: "nebula-icon-pack",
  summary: "Crisp interface icons for product dashboards.",
  description: "A vector icon collection with editable strokes and glyphs.",
  tags: ["icons", "vector"],
  priceMinor: 1500,
});
const zenith = await buildProduct({
  categoryId: classicCategory.id,
  title: "Zenith Font Duo",
  slug: "zenith-font-duo",
  summary: "An editorial serif and sans pairing.",
  description: "Two variable font families tuned for long-form reading.",
  tags: ["fonts", "serif"],
  priceMinor: 4200,
  licenseType: "commercial",
});
// Replace Zenith's default PDF attachment with a ZIP archive for file-type filtering.
const zenithZip = await uploadFile(seller.agent, zenith.id, {
  name: "font-duo.zip",
  bytes: ZIP_BYTES,
  contentType: "application/zip",
});
assert.equal(zenithZip.status, 201);

const aurora = await buildProduct({
  title: "Aurora Sound Loops",
  slug: "aurora-sound-loops",
  summary: "Warm analog loops for ambient tracks.",
  description: "Loop stems recorded through tape saturation.",
  tags: ["audio", "loops"],
  priceMinor: 2600,
});
const auroraZip = await uploadFile(seller.agent, aurora.id, {
  name: "ambient-loops.zip",
  bytes: ZIP_BYTES,
  contentType: "application/zip",
});
assert.equal(auroraZip.status, 201);

// Keep only the ZIP delivery files on the two archive products (nebula keeps its PDF).
const removedPdfs = await ctx.collections.get("productFiles").deleteMany({
  productId: { $in: [new ObjectId(zenith.id), new ObjectId(aurora.id)] },
  extension: "pdf",
});
assert.equal(removedPdfs.deletedCount, 2);
// Uploading an attachment to a live listing sends it back to review; re-approve for catalog tests.
await ctx.collections
  .get("products")
  .updateMany(
    { _id: { $in: [new ObjectId(zenith.id), new ObjectId(aurora.id)] } },
    { $set: { status: "approved" } },
  );

await createDraftProduct(seller.agent, {
  categoryId: modernCategory.id,
  title: "Nebula Draft Icons",
  priceMinor: 900,
});

// Deterministic analytics/date values for sorting, range filters, and created dates.
await ctx.collections.get("products").updateOne(
  { _id: new ObjectId(nebula.id) },
  {
    $set: {
      createdAt: new Date("2026-01-10T12:00:00.000Z"),
      ratingAvg: 4.8,
      ratingCount: 2,
      totalSales: 2,
    },
  },
);
await ctx.collections.get("products").updateOne(
  { _id: new ObjectId(aurora.id) },
  {
    $set: {
      createdAt: new Date("2026-02-15T12:00:00.000Z"),
      ratingAvg: 4.2,
      ratingCount: 4,
      totalSales: 5,
    },
  },
);
await ctx.collections.get("products").updateOne(
  { _id: new ObjectId(zenith.id) },
  {
    $set: {
      createdAt: new Date("2026-03-20T12:00:00.000Z"),
      ratingAvg: 3.5,
      ratingCount: 3,
      totalSales: 9,
    },
  },
);

const base = `/api/v1/products?seller=${seller.application.slug}`;

async function slugs(query) {
  const response = await freshAgent(ctx.app).get(`${base}&${query}`).expect(200);
  return response.body.data.map((item) => item.slug);
}

test("catalog supports field-specific search, tag/file/date/rating/sales filters, and every sort mode", async () => {
  // Name and description search operate independently of the general keyword search.
  assert.deepEqual(await slugs("name=NEBULA"), [nebula.slug]);
  assert.deepEqual(await slugs("description=variable%20font"), [zenith.slug]);
  assert.deepEqual(await slugs("description=tape%20saturation"), [aurora.slug]);
  assert.deepEqual(await slugs("tag=VECTOR"), [nebula.slug]);
  assert.deepEqual(await slugs("tag=does-not-exist"), []);

  // File-type filtering matches the extension of attached delivery files.
  assert.deepEqual(await slugs("fileType=pdf&sort=price_asc"), [nebula.slug]);
  assert.deepEqual(await slugs("fileType=.ZIP&sort=price_asc"), [aurora.slug, zenith.slug]);
  assert.deepEqual(await slugs("fileType=rar"), []);

  // Creation date range (inclusive), sales range, and rating range.
  assert.deepEqual(await slugs("createdFrom=2026-02-01&sort=price_asc"), [
    aurora.slug,
    zenith.slug,
  ]);
  assert.deepEqual(await slugs("createdTo=2026-02-28T23%3A59%3A59.999Z&sort=price_asc"), [
    nebula.slug,
    aurora.slug,
  ]);
  assert.deepEqual(await slugs("createdFrom=2026-02-01&createdTo=2026-03-01"), [aurora.slug]);
  assert.deepEqual(await slugs("minSales=5&maxSales=6"), [aurora.slug]);
  assert.deepEqual(await slugs("minSales=6"), [zenith.slug]);
  assert.deepEqual(await slugs("maxSales=5&sort=price_asc"), [nebula.slug, aurora.slug]);
  assert.deepEqual(await slugs("minRating=4&maxRating=4.5"), [aurora.slug]);
  assert.deepEqual(await slugs("maxRating=3.6"), [zenith.slug]);

  // Combined filters intersect.
  assert.deepEqual(await slugs("fileType=zip&minRating=4&maxPriceMinor=3000"), [aurora.slug]);
  assert.deepEqual(await slugs("tag=icons&fileType=zip"), []);

  // Every sort mode has a deterministic order across the three approved products.
  assert.deepEqual(await slugs("sort=title_asc"), [aurora.slug, nebula.slug, zenith.slug]);
  assert.deepEqual(await slugs("sort=title_desc"), [zenith.slug, nebula.slug, aurora.slug]);
  assert.deepEqual(await slugs("sort=price_asc"), [nebula.slug, aurora.slug, zenith.slug]);
  assert.deepEqual(await slugs("sort=price_desc"), [zenith.slug, aurora.slug, nebula.slug]);
  assert.deepEqual(await slugs("sort=rating"), [nebula.slug, aurora.slug, zenith.slug]);
  assert.deepEqual(await slugs("sort=rating_asc"), [zenith.slug, aurora.slug, nebula.slug]);
  assert.deepEqual(await slugs("sort=trending"), [zenith.slug, aurora.slug, nebula.slug]);
  assert.deepEqual(await slugs("sort=sales_asc"), [nebula.slug, aurora.slug, zenith.slug]);
  assert.deepEqual(await slugs("sort=newest"), [zenith.slug, aurora.slug, nebula.slug]);
  assert.deepEqual(await slugs("sort=oldest"), [nebula.slug, aurora.slug, zenith.slug]);

  // Invalid combinations and malformed parameters are rejected with a clear validation error.
  for (const query of [
    "minSales=10&maxSales=2",
    "minRating=4.5&maxRating=2",
    "createdFrom=2026-03-01&createdTo=2026-02-01",
    "minSales=-1",
    "maxSales=-2",
    "minRating=6",
    "maxRating=-1",
    "createdFrom=not-a-date",
    "fileType=pdf%3Bdrop",
    "fileType=a-very-long-extension",
    "name=",
    "description=",
    "tag=",
    "sort=cheapest",
    "unknown=1",
  ]) {
    const response = await freshAgent(ctx.app).get(`${base}&${query}`);
    assert.equal(response.status, 422, `${query} -> ${response.status}`);
    assert.equal(response.body.error.code, "VALIDATION_ERROR", query);
  }

  // Draft/unapproved listings never leak into any filter or sort result.
  const listed = await slugs("sort=title_asc");
  assert.ok(!listed.includes("nebula-draft-icons"));
  assert.equal(listed.length, 3);
});

test("numbered pagination returns totals on catalog, orders, and admin payments and rejects mixed modes", async () => {
  const anonymous = freshAgent(ctx.app);

  // Catalog, page 1.
  const pageOne = await anonymous.get(`${base}&sort=title_asc&page=1&pageSize=2`).expect(200);
  assert.deepEqual(
    pageOne.body.data.map((item) => item.slug),
    [aurora.slug, nebula.slug],
  );
  assert.deepEqual(pageOne.body.pagination, {
    totalItems: 3,
    currentPage: 1,
    totalPages: 2,
    pageSize: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });
  assert.deepEqual(pageOne.body.pageInfo, { nextCursor: null, hasMore: true });

  // Catalog, last page.
  const pageTwo = await anonymous.get(`${base}&sort=title_asc&page=2&pageSize=2`).expect(200);
  assert.deepEqual(
    pageTwo.body.data.map((item) => item.slug),
    [zenith.slug],
  );
  assert.deepEqual(pageTwo.body.pagination, {
    totalItems: 3,
    currentPage: 2,
    totalPages: 2,
    pageSize: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });
  assert.deepEqual(pageTwo.body.pageInfo, { nextCursor: null, hasMore: false });

  // Past-the-end pages return empty data with truthful metadata.
  const beyond = await anonymous.get(`${base}&page=3&pageSize=2`).expect(200);
  assert.deepEqual(beyond.body.data, []);
  assert.equal(beyond.body.pagination.totalItems, 3);
  assert.equal(beyond.body.pagination.currentPage, 3);
  assert.equal(beyond.body.pagination.totalPages, 2);
  assert.equal(beyond.body.pagination.hasNextPage, false);
  assert.equal(beyond.body.pagination.hasPreviousPage, true);

  // pageSize defaults to limit when page is supplied on its own.
  const defaults = await anonymous.get(`${base}&page=1`).expect(200);
  assert.equal(defaults.body.pagination.pageSize, 20);
  assert.equal(defaults.body.data.length, 3);
  assert.equal(defaults.body.pagination.totalPages, 1);

  // Short-circuited filters still return numbered metadata (including a custom page number).
  const emptyCategory = await anonymous
    .get(`${base}&category=no-such-category&page=2&pageSize=2`)
    .expect(200);
  assert.deepEqual(emptyCategory.body.data, []);
  assert.deepEqual(emptyCategory.body.pagination, {
    totalItems: 0,
    currentPage: 2,
    totalPages: 0,
    pageSize: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });

  // Cursor + numbered pagination together is explicitly rejected.
  const cursorPage = await anonymous.get(`${base}&sort=title_asc&limit=1`).expect(200);
  const cursor = cursorPage.body.pageInfo.nextCursor;
  assert.ok(cursor);
  for (const suffix of ["page=1", "pageSize=1", "page=2&pageSize=1"]) {
    const mixed = await anonymous.get(
      `${base}&sort=title_asc&limit=1&cursor=${encodeURIComponent(cursor)}&${suffix}`,
    );
    assert.equal(mixed.status, 422, suffix);
    assert.equal(mixed.body.error.code, "INVALID_PAGINATION", suffix);
  }

  // Invalid numbered parameters never hit the database.
  for (const query of [
    "page=0",
    "page=-2",
    "page=abc",
    "pageSize=0",
    "pageSize=51",
    "pageSize=abc",
    "page=1.5",
  ]) {
    const response = await anonymous.get(`${base}&${query}`);
    assert.equal(response.status, 422, `${query} -> ${response.status}`);
    assert.equal(response.body.error.code, "VALIDATION_ERROR", query);
  }

  // Orders and admin payments expose the same numbered pagination contract.
  const buyer = await createBuyer(ctx, { name: "Pia Pager" });
  const createdOrders = [];
  for (let index = 0; index < 3; index += 1) {
    const created = await buyer.agent
      .post("/api/v1/orders")
      .send({ items: [{ productId: nebula.id }] })
      .expect(201);
    createdOrders.push(created.body.data);
  }

  const ordersPageOne = await buyer.agent.get("/api/v1/orders?page=1&pageSize=2").expect(200);
  assert.equal(ordersPageOne.body.data.length, 2);
  assert.deepEqual(ordersPageOne.body.pagination, {
    totalItems: 3,
    currentPage: 1,
    totalPages: 2,
    pageSize: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });
  const ordersPageTwo = await buyer.agent.get("/api/v1/orders?page=2&pageSize=2").expect(200);
  assert.equal(ordersPageTwo.body.data.length, 1);
  assert.equal(ordersPageTwo.body.pagination.hasNextPage, false);
  const listedIds = [...ordersPageOne.body.data, ...ordersPageTwo.body.data].map((o) => o.id);
  assert.equal(new Set(listedIds).size, 3);
  assert.deepEqual(new Set(listedIds), new Set(createdOrders.map((order) => order.id)));

  const mixedOrders = await buyer.agent
    .get(`/api/v1/orders?page=1&cursor=${encodeURIComponent(cursor)}`)
    .expect(422);
  assert.equal(mixedOrders.body.error.code, "INVALID_PAGINATION");

  const payments = ctx.collections.get("payments");
  const totalPayments = await payments.countDocuments();
  assert.equal(totalPayments, 3);

  const ledgerPageOne = await admin.agent
    .get("/api/v1/admin/payments?page=1&pageSize=2")
    .expect(200);
  assert.equal(ledgerPageOne.body.data.length, 2);
  assert.deepEqual(ledgerPageOne.body.pagination, {
    totalItems: 3,
    currentPage: 1,
    totalPages: 2,
    pageSize: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });
  assert.equal(ledgerPageOne.body.summary.total, 3);
  assert.equal(ledgerPageOne.body.data[0].buyer.id, buyer.user.id);
  assert.ok(ledgerPageOne.body.data[0].orderNumber);

  const ledgerPageTwo = await admin.agent
    .get("/api/v1/admin/payments?page=2&pageSize=2")
    .expect(200);
  assert.equal(ledgerPageTwo.body.data.length, 1);
  assert.equal(ledgerPageTwo.body.pagination.hasNextPage, false);
  assert.equal(ledgerPageTwo.body.pagination.hasPreviousPage, true);

  const ledgerCursor = await admin.agent.get("/api/v1/admin/payments?limit=1").expect(200);
  const mixedLedger = await admin.agent.get(
    `/api/v1/admin/payments?limit=1&page=1&cursor=${encodeURIComponent(
      ledgerCursor.body.pageInfo.nextCursor,
    )}`,
  );
  assert.equal(mixedLedger.status, 422);
  assert.equal(mixedLedger.body.error.code, "INVALID_PAGINATION");

  // Numbered pagination is protected: anonymous callers cannot read any buyer's orders.
  await anonymous.get("/api/v1/orders?page=1&pageSize=2").expect(401);
});

test("MongoDB indexes backing search, filters, aggregations, and payment lookups are created", async () => {
  const expected = {
    products: [
      "products_slug_unique",
      "products_status_price",
      "products_status_rating",
      "products_status_created",
      "products_status_title",
      "products_status_featured",
      "products_status_trending",
      "products_status_category_created",
      "products_status_seller_created",
      "products_text",
    ],
    productFiles: ["product_files_product_created", "product_files_extension_product"],
    orders: [
      "orders_number_unique",
      "orders_buyer_created",
      "orders_status_created",
      "orders_status_paid_at",
      "orders_item_product_status",
      "orders_item_seller_status",
    ],
    payments: ["payments_order_unique", "payments_buyer_created", "payments_status_created"],
    paymentAttempts: [
      "payment_attempts_tran_unique",
      "payment_attempts_order_created",
      "payment_attempts_payment_created",
      "payment_attempts_gateway_transaction",
      "payment_attempts_status_created",
    ],
    discounts: ["discounts_code_unique"],
    entitlements: [
      "entitlements_order_product_unique",
      "entitlements_buyer_status",
      "entitlements_order",
    ],
    reviews: [
      "reviews_product_buyer_unique",
      "reviews_product_status_created",
      "reviews_status_created",
    ],
    downloadEvents: ["download_events_buyer_downloaded"],
  };

  for (const [name, indexNames] of Object.entries(expected)) {
    const existing = await ctx.collections.get(name).listIndexes().toArray();
    const names = new Set(existing.map((index) => index.name));
    for (const indexName of indexNames) {
      assert.ok(names.has(indexName), `${name} is missing index ${indexName}`);
    }
  }

  // The catalog text index covers all four searchable fields.
  const productIndexes = await ctx.collections.get("products").listIndexes().toArray();
  const textIndex = productIndexes.find((index) => index.name === "products_text");
  assert.ok(textIndex, "products_text index is missing");
  assert.deepEqual(Object.keys(textIndex.weights).sort(), [
    "description",
    "summary",
    "tags",
    "title",
  ]);
});
