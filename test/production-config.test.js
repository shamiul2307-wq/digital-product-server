import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";

const { parseEnv } = await import("../src/config/env.js");

const IMGBB_API_KEY = "test-imgbb-key-0000000000000000";

const IMGBB_ENV = {
  STORAGE_DRIVER: "imgbb",
  IMGBB_API_KEY,
};

const PRODUCTION_ENV = {
  NODE_ENV: "production",
  CLIENT_ORIGIN: "https://pixelmart.example",
  CLIENT_URL: "https://pixelmart.example",
  SERVER_URL: "https://api.pixelmart.example",
  BETTER_AUTH_URL: "https://pixelmart.example",
  BETTER_AUTH_SECRET: "production-test-secret-that-is-long-enough-0001",
  MONGODB_URI: "mongodb+srv://user:pass@cluster.example/pixelmart",
  ...IMGBB_ENV,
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
  assert.equal(parsed.IMGBB_API_KEY, undefined);
  assert.equal(parsed.IMGBB_BASE_URL, "https://api.imgbb.com");
  assert.equal(parsed.IMGBB_TIMEOUT_MS, 15_000);
  assert.equal(parsed.SSLCOMMERZ_IS_LIVE, false);
});

test("a complete HTTPS production ImgBB configuration validates without UPLOAD_DIR", () => {
  const parsed = parseEnv(PRODUCTION_ENV);

  assert.equal(parsed.CLIENT_ORIGIN, "https://pixelmart.example");
  assert.equal(parsed.CLIENT_URL, "https://pixelmart.example");
  assert.equal(parsed.BETTER_AUTH_URL, "https://pixelmart.example");
  assert.equal(parsed.SERVER_URL, "https://api.pixelmart.example");
  assert.equal(parsed.STORAGE_DRIVER, "imgbb");
  assert.equal(parsed.IMGBB_API_KEY, IMGBB_API_KEY);
  assert.equal(parsed.IMGBB_BASE_URL, "https://api.imgbb.com");
  assert.equal(parsed.IMGBB_TIMEOUT_MS, 15_000);
  // Private digital product files remain on local disk even when images use ImgBB.
  assert.ok(path.isAbsolute(parsed.UPLOAD_DIR));
  assert.ok(!parsed.UPLOAD_DIR.includes("var/data"));

  const customized = parseEnv({
    ...PRODUCTION_ENV,
    IMGBB_BASE_URL: " https://api.imgbb.com ",
    IMGBB_TIMEOUT_MS: "20000",
  });
  assert.equal(customized.IMGBB_BASE_URL, "https://api.imgbb.com");
  assert.equal(customized.IMGBB_TIMEOUT_MS, 20_000);
});

test("production requires every public origin, auth, payment, and ImgBB variable", () => {
  for (const field of [
    "CLIENT_ORIGIN",
    "CLIENT_URL",
    "SERVER_URL",
    "BETTER_AUTH_URL",
    "STORAGE_DRIVER",
    "IMGBB_API_KEY",
    "MONGODB_URI",
    "BETTER_AUTH_SECRET",
    "SSLCOMMERZ_STORE_ID",
    "SSLCOMMERZ_STORE_PASSWORD",
  ]) {
    expectConfigError({ [field]: field === "STORAGE_DRIVER" ? "local" : "" }, field);
  }
});

test("production fails closed when STORAGE_DRIVER or IMGBB_API_KEY is omitted", () => {
  const incidentEnv = {
    ...PRODUCTION_ENV,
    VERCEL_ENV: "production",
    UPLOAD_DIR: "/tmp/pixelmart-storage",
  };
  delete incidentEnv.STORAGE_DRIVER;
  delete incidentEnv.IMGBB_API_KEY;

  assert.throws(
    () => parseEnv(incidentEnv),
    (error) => {
      assert.match(error.message, /STORAGE_DRIVER: must be imgbb when NODE_ENV=production/);
      assert.ok(!error.message.includes(IMGBB_API_KEY));
      return true;
    },
  );

  assert.throws(
    () => parseEnv({ ...PRODUCTION_ENV, IMGBB_API_KEY: undefined }),
    (error) => {
      assert.match(error.message, /IMGBB_API_KEY:/);
      assert.ok(!error.message.includes(IMGBB_API_KEY));
      return true;
    },
  );

  const configured = parseEnv({
    ...incidentEnv,
    STORAGE_DRIVER: "imgbb",
    IMGBB_API_KEY,
  });
  assert.equal(configured.STORAGE_DRIVER, "imgbb");
  assert.equal(configured.IMGBB_BASE_URL, "https://api.imgbb.com");
});

test("production rejects non-ImgBB storage drivers and validates ImgBB formats without echoing values", () => {
  expectConfigError({ STORAGE_DRIVER: "local" }, "STORAGE_DRIVER");
  expectConfigError({ STORAGE_DRIVER: undefined }, "STORAGE_DRIVER");
  expectConfigError({ STORAGE_DRIVER: "cloudinary" }, "STORAGE_DRIVER");
  expectConfigError({ STORAGE_DRIVER: "r2" }, "STORAGE_DRIVER");
  expectConfigError({ STORAGE_DRIVER: "s3" }, "STORAGE_DRIVER");

  expectConfigError({ IMGBB_API_KEY: "short" }, "IMGBB_API_KEY");
  expectConfigError({ IMGBB_API_KEY: "bad key!" }, "IMGBB_API_KEY");
  expectConfigError({ IMGBB_API_KEY: "a".repeat(129) }, "IMGBB_API_KEY");

  for (const baseUrl of [
    "http://api.imgbb.com",
    "https://api.imgbb.com/",
    "https://api.imgbb.com/v2",
    "https://evil.example",
    "https://user:pass@api.imgbb.com",
    "https://api.imgbb.com?x=1",
    "not-a-url",
  ]) {
    expectConfigError({ IMGBB_BASE_URL: baseUrl }, "IMGBB_BASE_URL");
  }

  expectConfigError({ IMGBB_TIMEOUT_MS: "500" }, "IMGBB_TIMEOUT_MS");
  expectConfigError({ IMGBB_TIMEOUT_MS: "60001" }, "IMGBB_TIMEOUT_MS");

  assert.throws(
    () =>
      parseEnv({
        ...PRODUCTION_ENV,
        IMGBB_API_KEY: "bad key!",
        IMGBB_BASE_URL: "http://evil.example",
      }),
    (error) => {
      for (const field of ["IMGBB_API_KEY", "IMGBB_BASE_URL"]) {
        assert.match(error.message, new RegExp(`${field}:`));
      }
      for (const rawValue of ["bad key!", "http://evil.example"]) {
        assert.ok(!error.message.includes(rawValue));
      }
      return true;
    },
  );
});

test("development ImgBB mode requires a key and validates supplied ImgBB fields even in local mode", () => {
  assert.throws(
    () => parseEnv({ NODE_ENV: "development", STORAGE_DRIVER: "imgbb" }),
    /IMGBB_API_KEY:/,
  );
  assert.throws(
    () => parseEnv({ NODE_ENV: "development", ...IMGBB_ENV, IMGBB_API_KEY: "" }),
    /IMGBB_API_KEY:/,
  );

  const parsed = parseEnv({ NODE_ENV: "development", ...IMGBB_ENV });
  assert.equal(parsed.STORAGE_DRIVER, "imgbb");
  assert.equal(parsed.IMGBB_API_KEY, IMGBB_API_KEY);
  assert.equal(parsed.IMGBB_BASE_URL, "https://api.imgbb.com");

  // Tests and local development may target a local fake ImgBB server.
  const localFake = parseEnv({
    NODE_ENV: "development",
    ...IMGBB_ENV,
    IMGBB_BASE_URL: "http://127.0.0.1:5999",
  });
  assert.equal(localFake.IMGBB_BASE_URL, "http://127.0.0.1:5999");

  assert.throws(
    () => parseEnv({ NODE_ENV: "development", IMGBB_API_KEY: "short" }),
    /IMGBB_API_KEY:/,
  );
  assert.throws(
    () => parseEnv({ NODE_ENV: "development", IMGBB_BASE_URL: "ftp://api.imgbb.com" }),
    /IMGBB_BASE_URL:/,
  );

  const localWithKey = parseEnv({
    NODE_ENV: "development",
    ...IMGBB_ENV,
    STORAGE_DRIVER: "local",
  });
  assert.equal(localWithKey.STORAGE_DRIVER, "local");
  assert.equal(localWithKey.IMGBB_API_KEY, IMGBB_API_KEY);
});

test("IMGBB_API_KEY is trimmed and surrounding whitespace is not treated as part of the key", () => {
  const parsed = parseEnv({
    NODE_ENV: "development",
    ...IMGBB_ENV,
    IMGBB_API_KEY: `  ${IMGBB_API_KEY}  `,
  });
  assert.equal(parsed.IMGBB_API_KEY, IMGBB_API_KEY);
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
