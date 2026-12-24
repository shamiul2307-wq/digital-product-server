import assert from "node:assert/strict";
import test from "node:test";
import request from "supertest";

process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";

const { default: app } = await import("../src/app.js");

test("GET /health/live reports the API process as alive", async () => {
  const response = await request(app).get("/health/live").expect(200);

  assert.equal(response.body.status, "ok");
  assert.equal(response.body.service, "pixelmart-api");
  assert.equal(typeof response.body.uptimeSeconds, "number");
  assert.ok(!Number.isNaN(Date.parse(response.body.timestamp)));
  assert.ok(response.headers["x-request-id"]);
  assert.equal(response.headers["cache-control"], "no-store");
});

test("GET /health/live preserves a valid incoming request ID", async () => {
  const response = await request(app)
    .get("/health/live")
    .set("X-Request-Id", "test-request.123")
    .expect(200);

  assert.equal(response.headers["x-request-id"], "test-request.123");
});

test("GET /health/live replaces an unsafe incoming request ID", async () => {
  const response = await request(app)
    .get("/health/live")
    .set("X-Request-Id", "bad id with spaces")
    .expect(200);

  assert.notEqual(response.headers["x-request-id"], "bad id with spaces");
  assert.match(response.headers["x-request-id"], /^[0-9a-f-]{36}$/);
});

test("GET /health/ready is degraded and 503 before a database connection", async () => {
  const response = await request(app).get("/health/ready").expect(503);

  assert.equal(response.body.status, "degraded");
  assert.ok(["not_configured", "disconnected"].includes(response.body.checks.mongodb));
  assert.equal(response.headers["cache-control"], "no-store");
});

test("unknown routes return a structured 404 with request ID", async () => {
  const response = await request(app).get("/does-not-exist").expect(404);

  assert.equal(response.body.error.code, "NOT_FOUND");
  assert.equal(typeof response.body.error.requestId, "string");
});

test("malformed JSON returns a structured 400", async () => {
  const response = await request(app)
    .post("/health/live")
    .set("Content-Type", "application/json")
    .send('{"broken":')
    .expect(400);

  assert.equal(response.body.error.code, "INVALID_JSON");
});

test("security headers and disabled powered-by header are present", async () => {
  const response = await request(app).get("/health/live").expect(200);

  assert.equal(response.headers["x-powered-by"], undefined);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["x-frame-options"], "SAMEORIGIN");
});
