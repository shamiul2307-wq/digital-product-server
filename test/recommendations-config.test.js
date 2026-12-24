import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  createAdmin,
  createApprovedProduct,
  createApprovedSeller,
  createCategory,
  createTestContext,
  freshAgent,
} from "./helpers.js";

// Forced OpenAI provider without a key, with a tiny rate-limit budget to
// verify both the "not configured" contract and the public AI rate limiter.
const ctx = await createTestContext({
  env: {
    AI_PROVIDER: "openai",
    AI_RATE_LIMIT_MAX: "2",
    AI_RATE_LIMIT_WINDOW_MS: "60000",
  },
});

after(async () => {
  await ctx.teardown();
});

// The catalog must not be empty, otherwise the service short-circuits before
// it ever needs a provider (and before it checks for a missing key).
const admin = await createAdmin(ctx);
const seller = await createApprovedSeller(ctx, admin.agent, {
  name: "Nina NoKey",
  storeName: "NoKey Studio",
});
const category = await createCategory(admin.agent, {
  name: "Unconfigured Kits",
  slug: "unconfigured-kits",
});
await createApprovedProduct(ctx, admin.agent, seller.agent, {
  categoryId: category.id,
  title: "Configured Catalog Product",
  slug: "configured-catalog-product",
  tags: ["icons"],
  priceMinor: 1500,
});

function postRecommendation(body, configure) {
  const request = freshAgent(ctx.app).post("/api/v1/recommendations");
  if (configure) {
    configure(request);
  }
  return request.send(body);
}

test("OpenAI mode without a server-side key fails closed and recommendations are rate limited", async () => {
  // First request: fails closed with 503, no provider call, no configuration detail leaked.
  const first = await postRecommendation({ query: "icons for my dashboard", limit: 3 });
  assert.equal(first.status, 503);
  assert.equal(first.body.error.code, "AI_NOT_CONFIGURED");
  assert.equal(
    first.body.error.message,
    "Product recommendations are not configured for this environment.",
  );
  assert.equal(first.headers["ratelimit-limit"], "2");
  assert.equal(first.headers["ratelimit-remaining"], "1");
  assert.equal(first.headers["ratelimit-reset"] !== undefined, true);

  // Client-supplied credentials cannot configure the provider.
  const second = await postRecommendation({ query: "icons for my dashboard" }, (request) => {
    request.set("Authorization", "Bearer sk-attacker-supplied-key");
    request.set("X-Api-Key", "sk-attacker-supplied-key");
  });
  assert.equal(second.status, 503);
  assert.equal(second.body.error.code, "AI_NOT_CONFIGURED");
  assert.equal(second.headers["ratelimit-remaining"], "0");
  assert.ok(!JSON.stringify(second.body).includes("sk-attacker-supplied-key"));

  // Third request within the window is throttled before validation or provider work.
  const third = await postRecommendation({ query: "icons for my dashboard" });
  assert.equal(third.status, 429);
  assert.equal(third.body.error.code, "RATE_LIMITED");
  assert.equal(third.headers["ratelimit-limit"], "2");
  assert.equal(third.headers["ratelimit-remaining"], "0");
  assert.ok(Number(third.headers["retry-after"]) >= 1);
  assert.ok(Number(third.headers["ratelimit-reset"]) > 0);

  // Even invalid payloads are throttled while the budget is exhausted.
  const fourth = await postRecommendation({ query: "" });
  assert.equal(fourth.status, 429);
  assert.equal(fourth.body.error.code, "RATE_LIMITED");
});
