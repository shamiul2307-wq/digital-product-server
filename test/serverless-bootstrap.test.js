import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";
import request from "supertest";

test("first API request lazily initializes storage, MongoDB, and schema without server.js", async () => {
  const mongo = await MongoMemoryServer.create({
    binary: { version: "7.0.28" },
    instance: { launchTimeout: 60_000 },
  });
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), "pixelmart-bootstrap-uploads-"));

  process.env.NODE_ENV = "test";
  process.env.LOG_LEVEL = "silent";
  process.env.MONGODB_URI = mongo.getUri();
  process.env.MONGODB_DB_NAME = "pixelmart_bootstrap_test";
  process.env.UPLOAD_DIR = uploadDir;
  process.env.AI_PROVIDER = "heuristic";

  const [{ default: app }, { closeDatabase, getDatabase }] = await Promise.all([
    import("../src/app.js"),
    import("../src/config/database.js"),
  ]);

  try {
    // A readiness probe on a cold serverless instance must connect MongoDB itself.
    const ready = await request(app).get("/health/ready").expect(200);
    assert.equal(ready.body.status, "ready");
    assert.deepEqual(ready.body.checks, { mongodb: "connected", storage: "ready" });

    const categories = await request(app).get("/api/v1/categories").expect(200);
    assert.deepEqual(categories.body.data, []);

    const collections = await getDatabase().listCollections({}, { nameOnly: true }).toArray();
    const names = new Set(collections.map((collection) => collection.name));
    assert.ok(names.has("users"));
    assert.ok(names.has("products"));
    assert.ok(names.has("orders"));
  } finally {
    await closeDatabase();
    await mongo.stop();
    await rm(uploadDir, { recursive: true, force: true });
  }
});
