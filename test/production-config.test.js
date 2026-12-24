import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";

const { parseEnv } = await import("../src/config/env.js");

const CLOUDINARY_ENV = {
  STORAGE_DRIVER: "cloudinary",
  CLOUDINARY_CLOUD_NAME: "pixelmart-prod",
  CLOUDINARY_API_KEY: "123456789012345",
  CLOUDINARY_API_SECRET: "test-api-secret-00000000000000000000",
};

const PRODUCTION_ENV = {
  NODE_ENV: "production",
  CLIENT_ORIGIN: "https://pixelmart.example",
  CLIENT_URL: "https://pixelmart.example",
  SERVER_URL: "https://api.pixelmart.example",
  BETTER_AUTH_URL: "https://pixelmart.example",
  BETTER_AUTH_SECRET: "production-test-secret-that-is-long-enough-0001",
  MONGODB_URI: "mongodb+srv://user:pass@cluster.example/pixelmart",
  ...CLOUDINARY_ENV,
  SSLCOMMERZ_STORE_ID: "store-id",
  SSLCOMMERZ_STORE_PASSWORD: "store-password",
  AI_PROVIDER: "heuristic",
};

function expectConfigError(overrides, field) {
  assert.throws(
    () => parseEnv({ ...PRODUCTION_ENV, ...overrides }),
    (error) => error.message.includes(`${field}:`),
  );
}

test("development defaults use local storage and stay permissive without production secrets", () => {
  const parsed = parseEnv({ NODE_ENV: "development" });

  assert.equal(parsed.CLIENT_ORIGIN, "http://localhost:3000");
  assert.equal(parsed.CLIENT_URL, "http://localhost:3000");
  assert.equal(parsed.BETTER_AUTH_URL, "http://localhost:3000");
  assert.equal(parsed.SERVER_URL, "http://localhost:4000");
  assert.equal(parsed.STORAGE_DRIVER, "local");
  assert.ok(parsed.BETTER_AUTH_SECRET);
  assert.equal(parsed.CLOUDINARY_CLOUD_NAME, undefined);
  assert.equal(parsed.CLOUDINARY_API_KEY, undefined);
  assert.equal(parsed.CLOUDINARY_API_SECRET, undefined);
  assert.equal(parsed.CLOUDINARY_ASSET_PREFIX, "pixelmart");
  assert.equal(parsed.SSLCOMMERZ_IS_LIVE, false);
});

test("a complete HTTPS production Cloudinary configuration validates without UPLOAD_DIR", () => {
  const parsed = parseEnv(PRODUCTION_ENV);

  assert.equal(parsed.CLIENT_ORIGIN, "https://pixelmart.example");
  assert.equal(parsed.CLIENT_URL, "https://pixelmart.example");
  assert.equal(parsed.BETTER_AUTH_URL, "https://pixelmart.example");
  assert.equal(parsed.SERVER_URL, "https://api.pixelmart.example");
  assert.equal(parsed.STORAGE_DRIVER, "cloudinary");
  assert.equal(parsed.CLOUDINARY_CLOUD_NAME, CLOUDINARY_ENV.CLOUDINARY_CLOUD_NAME);
  assert.equal(parsed.CLOUDINARY_API_KEY, CLOUDINARY_ENV.CLOUDINARY_API_KEY);
  assert.equal(parsed.CLOUDINARY_API_SECRET, CLOUDINARY_ENV.CLOUDINARY_API_SECRET);
  assert.equal(parsed.CLOUDINARY_ASSET_PREFIX, "pixelmart");
  assert.ok(path.isAbsolute(parsed.UPLOAD_DIR));
  assert.ok(!parsed.UPLOAD_DIR.includes("var/data"));

  const prefixed = parseEnv({
    ...PRODUCTION_ENV,
    CLOUDINARY_ASSET_PREFIX: " pixelmart/prod-1 ",
  });
  assert.equal(prefixed.CLOUDINARY_ASSET_PREFIX, "pixelmart/prod-1");
});

test("production requires every public origin, auth, payment, and Cloudinary variable", () => {
  for (const field of [
    "CLIENT_ORIGIN",
    "CLIENT_URL",
    "SERVER_URL",
    "BETTER_AUTH_URL",
    "STORAGE_DRIVER",
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
    "MONGODB_URI",
    "BETTER_AUTH_SECRET",
    "SSLCOMMERZ_STORE_ID",
    "SSLCOMMERZ_STORE_PASSWORD",
  ]) {
    expectConfigError({ [field]: field === "STORAGE_DRIVER" ? "local" : "" }, field);
  }
});

test("production fails closed when STORAGE_DRIVER is omitted instead of falling back to local disk", () => {
  // Reproduces a production runtime configured with Cloudinary credentials and a
  // writable /tmp upload directory, but without an explicit Cloudinary driver.
  const incidentEnv = {
    ...PRODUCTION_ENV,
    VERCEL_ENV: "production",
    UPLOAD_DIR: "/tmp/pixelmart-storage",
  };
  delete incidentEnv.STORAGE_DRIVER;

  assert.throws(
    () => parseEnv(incidentEnv),
    (error) => {
      assert.match(error.message, /STORAGE_DRIVER: must be cloudinary when NODE_ENV=production/);
      assert.ok(!error.message.includes(CLOUDINARY_ENV.CLOUDINARY_API_KEY));
      assert.ok(!error.message.includes(CLOUDINARY_ENV.CLOUDINARY_API_SECRET));
      return true;
    },
  );

  const configured = parseEnv({
    ...incidentEnv,
    STORAGE_DRIVER: "cloudinary",
  });
  assert.equal(configured.STORAGE_DRIVER, "cloudinary");
  assert.equal(configured.CLOUDINARY_ASSET_PREFIX, "pixelmart");
});

test("production rejects local or legacy storage drivers and validates Cloudinary formats without echoing values", () => {
  expectConfigError({ STORAGE_DRIVER: "local" }, "STORAGE_DRIVER");
  expectConfigError({ STORAGE_DRIVER: undefined }, "STORAGE_DRIVER");
  expectConfigError({ STORAGE_DRIVER: "r2" }, "STORAGE_DRIVER");
  expectConfigError({ STORAGE_DRIVER: "s3" }, "STORAGE_DRIVER");

  expectConfigError({ CLOUDINARY_CLOUD_NAME: "bad cloud name" }, "CLOUDINARY_CLOUD_NAME");
  expectConfigError({ CLOUDINARY_CLOUD_NAME: "bad!" }, "CLOUDINARY_CLOUD_NAME");
  expectConfigError({ CLOUDINARY_API_KEY: "short" }, "CLOUDINARY_API_KEY");
  expectConfigError({ CLOUDINARY_API_KEY: "bad key!" }, "CLOUDINARY_API_KEY");
  expectConfigError({ CLOUDINARY_API_SECRET: "too-short" }, "CLOUDINARY_API_SECRET");

  for (const prefix of [
    "PascalCase",
    "a//b",
    "/leading",
    "trailing/",
    "has.dot",
    "has space",
    "a".repeat(129),
  ]) {
    expectConfigError({ CLOUDINARY_ASSET_PREFIX: prefix }, "CLOUDINARY_ASSET_PREFIX");
  }

  assert.throws(
    () =>
      parseEnv({
        ...PRODUCTION_ENV,
        CLOUDINARY_CLOUD_NAME: "bad cloud name",
        CLOUDINARY_API_KEY: "bad key!",
        CLOUDINARY_API_SECRET: "short-secret",
        CLOUDINARY_ASSET_PREFIX: "Bad/Prefix",
      }),
    (error) => {
      for (const field of [
        "CLOUDINARY_CLOUD_NAME",
        "CLOUDINARY_API_KEY",
        "CLOUDINARY_API_SECRET",
        "CLOUDINARY_ASSET_PREFIX",
      ]) {
        assert.match(error.message, new RegExp(`${field}:`));
      }
      for (const rawValue of ["bad cloud name", "bad key!", "short-secret", "Bad/Prefix"]) {
        assert.ok(!error.message.includes(rawValue));
      }
      return true;
    },
  );
});

test("development Cloudinary mode requires all credentials and validates supplied fields even in local mode", () => {
  for (const field of ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) {
    assert.throws(
      () => parseEnv({ NODE_ENV: "development", ...CLOUDINARY_ENV, [field]: "" }),
      (error) => error.message.includes(`${field}:`),
    );
  }

  const parsed = parseEnv({ NODE_ENV: "development", ...CLOUDINARY_ENV });
  assert.equal(parsed.STORAGE_DRIVER, "cloudinary");
  assert.equal(parsed.CLOUDINARY_CLOUD_NAME, CLOUDINARY_ENV.CLOUDINARY_CLOUD_NAME);
  assert.equal(parsed.CLOUDINARY_API_KEY, CLOUDINARY_ENV.CLOUDINARY_API_KEY);
  assert.equal(parsed.CLOUDINARY_API_SECRET, CLOUDINARY_ENV.CLOUDINARY_API_SECRET);
  assert.equal(parsed.CLOUDINARY_ASSET_PREFIX, "pixelmart");

  const prefixed = parseEnv({
    NODE_ENV: "development",
    ...CLOUDINARY_ENV,
    CLOUDINARY_ASSET_PREFIX: "dev/pixelmart",
  });
  assert.equal(prefixed.CLOUDINARY_ASSET_PREFIX, "dev/pixelmart");

  assert.throws(
    () => parseEnv({ NODE_ENV: "development", CLOUDINARY_CLOUD_NAME: "bad cloud name" }),
    /CLOUDINARY_CLOUD_NAME:/,
  );
  assert.throws(
    () => parseEnv({ NODE_ENV: "development", CLOUDINARY_ASSET_PREFIX: "Bad/Prefix" }),
    /CLOUDINARY_ASSET_PREFIX:/,
  );
  assert.throws(
    () => parseEnv({ NODE_ENV: "development", CLOUDINARY_API_SECRET: "short" }),
    /CLOUDINARY_API_SECRET:/,
  );

  const localWithCredentials = parseEnv({
    NODE_ENV: "development",
    ...CLOUDINARY_ENV,
    STORAGE_DRIVER: "local",
  });
  assert.equal(localWithCredentials.STORAGE_DRIVER, "local");
  assert.equal(localWithCredentials.CLOUDINARY_CLOUD_NAME, CLOUDINARY_ENV.CLOUDINARY_CLOUD_NAME);
});

test("production rejects insecure http public origins", () => {
  for (const field of ["CLIENT_ORIGIN", "CLIENT_URL", "SERVER_URL", "BETTER_AUTH_URL"]) {
    expectConfigError({ [field]: "http://pixelmart.example" }, field);
  }
});

test("production requires CLIENT_URL and BETTER_AUTH_URL to match CLIENT_ORIGIN", () => {
  expectConfigError({ CLIENT_URL: "https://www.pixelmart.example" }, "CLIENT_URL");
  expectConfigError({ BETTER_AUTH_URL: "https://www.pixelmart.example" }, "BETTER_AUTH_URL");
});

test("NODE_ENV surrounding whitespace is trimmed without weakening the enum", () => {
  const parsed = parseEnv({ ...PRODUCTION_ENV, NODE_ENV: " production " });
  assert.equal(parsed.NODE_ENV, "production");

  const preview = parseEnv({ ...PRODUCTION_ENV, NODE_ENV: "\tproduction\n" });
  assert.equal(preview.NODE_ENV, "production");

  assert.equal(parseEnv({}).NODE_ENV, "development");
  assert.equal(parseEnv({ NODE_ENV: "development" }).NODE_ENV, "development");
  assert.equal(parseEnv({ NODE_ENV: " test " }).NODE_ENV, "test");

  for (const invalid of [
    "",
    "   ",
    "prod",
    "Production",
    "PRODUCTION",
    "staging",
    "development2",
  ]) {
    expectConfigError({ NODE_ENV: invalid }, "NODE_ENV");
  }
});

test("Vercel production deployments must run with NODE_ENV=production", () => {
  const parsed = parseEnv({ ...PRODUCTION_ENV, VERCEL_ENV: "production" });
  assert.equal(parsed.NODE_ENV, "production");

  expectConfigError({ NODE_ENV: "development", VERCEL_ENV: "production" }, "NODE_ENV");
  expectConfigError({ NODE_ENV: "test", VERCEL_ENV: "production" }, "NODE_ENV");
  expectConfigError({ NODE_ENV: undefined, VERCEL_ENV: "production" }, "NODE_ENV");

  // Preview deployments are not production and keep the explicit NODE_ENV behavior.
  const preview = parseEnv({ ...PRODUCTION_ENV, NODE_ENV: "development", VERCEL_ENV: "preview" });
  assert.equal(preview.NODE_ENV, "development");

  assert.throws(() => parseEnv({ ...PRODUCTION_ENV, VERCEL_ENV: "staging" }), /VERCEL_ENV:/);
});

test("production rejects the development auth secret and HTTP gateway overrides", () => {
  expectConfigError(
    { BETTER_AUTH_SECRET: "pixelmart-development-only-auth-secret-change-before-production-0000" },
    "BETTER_AUTH_SECRET",
  );
  expectConfigError({ SSLCOMMERZ_BASE_URL: "http://127.0.0.1:9999" }, "SSLCOMMERZ_BASE_URL");
  expectConfigError(
    { AI_PROVIDER: "auto", AI_API_KEY: "", AI_BASE_URL: "http://127.0.0.1:9999" },
    "AI_BASE_URL",
  );
});

test("production requires an AI key unless the deterministic provider is forced", () => {
  expectConfigError({ AI_PROVIDER: "auto", AI_API_KEY: "" }, "AI_API_KEY");
  expectConfigError({ AI_PROVIDER: "openai", AI_API_KEY: "" }, "AI_API_KEY");

  const configured = parseEnv({
    ...PRODUCTION_ENV,
    AI_PROVIDER: "auto",
    AI_API_KEY: "sk-test-key",
  });
  assert.equal(configured.AI_MODEL, "gpt-4o-mini");
  assert.equal(configured.AI_BASE_URL, "https://api.openai.com/v1");
});

test("Google OAuth credentials must be configured as a pair", () => {
  assert.throws(
    () => parseEnv({ ...PRODUCTION_ENV, GOOGLE_CLIENT_ID: "client-id" }),
    /GOOGLE_CLIENT_SECRET:/,
  );
});
