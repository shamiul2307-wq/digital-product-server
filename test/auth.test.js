import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ObjectId } from "mongodb";
import {
  DEFAULT_PASSWORD,
  createAdmin,
  createTestContext,
  freshAgent,
  signIn,
  signUp,
  uniqueEmail,
} from "./helpers.js";

const ctx = await createTestContext();

after(async () => {
  await ctx.teardown();
});

test("GET /api/auth/providers advertises email/password and no Google when unconfigured", async () => {
  const response = await freshAgent(ctx.app).get("/api/auth/providers").expect(200);
  assert.deepEqual(response.body, { data: { emailPassword: true, google: false } });
});

test("email sign-up creates a buyer session and ignores client-supplied role", async () => {
  const email = uniqueEmail("signup");
  const agent = freshAgent(ctx.app);
  const response = await agent.post("/api/auth/sign-up/email").send({
    name: "Bea Buyer",
    email,
    password: DEFAULT_PASSWORD,
    role: "admin",
    status: "suspended",
  });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.user.email, email);

  const me = await agent.get("/api/v1/me").expect(200);
  assert.equal(me.body.data.role, "buyer");
  assert.equal(me.body.data.status, "active");

  const stored = await ctx.collections.get("users").findOne({ email });
  assert.equal(stored.role, "buyer");
  assert.equal(stored.status, "active");
});

test("session creation check is transaction-aware during sign-up and still blocks suspended users", async () => {
  const { buildAuthOptions } = await import("../src/lib/auth.js");
  const options = buildAuthOptions({
    db: { collection: () => ({ findOne: async () => null }) },
    client: null,
    config: {
      NODE_ENV: "development",
      BETTER_AUTH_URL: "http://localhost:3000",
      BETTER_AUTH_SECRET: "test-only-auth-secret-with-more-than-32-chars-000",
      CLIENT_ORIGIN: "http://localhost:3000",
    },
  });
  const before = options.databaseHooks.session.create.before;
  const userId = new ObjectId().toHexString();
  const contextFor = (user) => ({
    context: {
      internalAdapter: {
        findUserById: async (id) => (user && id === userId ? user : null),
      },
    },
  });

  // The outer collection lookup returns null (the user is uncommitted inside the
  // sign-up transaction), but the transaction-aware internal adapter sees it.
  await before({ userId }, contextFor({ id: userId, status: "active" }));

  await assert.rejects(
    before({ userId }, contextFor({ id: userId, status: "suspended" })),
    (error) => {
      assert.equal(error.statusCode, 403);
      assert.equal(error.body.code, "ACCOUNT_SUSPENDED");
      return true;
    },
  );

  await assert.rejects(before({ userId }, contextFor(null)), (error) => {
    assert.equal(error.statusCode, 401);
    assert.equal(error.body.code, "UNAUTHENTICATED");
    return true;
  });
});

test("password policy rejects weak passwords on sign-up", async () => {
  for (const password of ["short", "alllowercase1", "ALLUPPERCASE1"]) {
    const response = await freshAgent(ctx.app)
      .post("/api/auth/sign-up/email")
      .send({ name: "Weak Pass", email: uniqueEmail("weak"), password });
    assert.equal(response.status, 400, `${password} -> ${JSON.stringify(response.body)}`);
  }

  const accepted = await signUp(ctx.app, {
    name: "Valid Pass",
    email: uniqueEmail("valid"),
    password: "short1A",
  });
  assert.ok(accepted.user.id);
});

test("duplicate email sign-up is rejected", async () => {
  const email = uniqueEmail("dupe");
  await signUp(ctx.app, { name: "First", email });
  const second = await freshAgent(ctx.app)
    .post("/api/auth/sign-up/email")
    .send({ name: "Second", email, password: DEFAULT_PASSWORD });

  assert.ok([409, 422].includes(second.status), `status ${second.status}`);
});

test("password reset and email verification endpoints are disabled", async () => {
  for (const [method, path] of [
    ["post", "/api/auth/request-password-reset"],
    ["post", "/api/auth/reset-password"],
    ["post", "/api/auth/send-verification-email"],
    ["get", "/api/auth/verify-email?token=abc"],
  ]) {
    const response = await freshAgent(ctx.app)[method](path).send({ email: "a@b.co" });
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(response.body.error.code, "NOT_FOUND");
  }
});

test("sign-in, session refresh, sign-out, and unauthenticated access", async () => {
  const email = uniqueEmail("session");
  const created = await signUp(ctx.app, { name: "Sam Session", email });

  await created.agent.get("/api/v1/me").expect(200);

  const wrong = await freshAgent(ctx.app)
    .post("/api/auth/sign-in/email")
    .send({ email, password: "WrongPass1" });
  assert.equal(wrong.status, 401);

  const signedIn = await signIn(ctx.app, { email });
  assert.equal(signedIn.response.status, 200);

  const session = await signedIn.agent.get("/api/auth/get-session").expect(200);
  assert.equal(session.body.user.email, email);

  const me = await signedIn.agent.get("/api/v1/me").expect(200);
  assert.equal(me.body.data.email, email);

  await freshAgent(ctx.app)
    .get("/api/v1/me")
    .expect(401)
    .expect((response) => {
      assert.equal(response.body.error.code, "UNAUTHENTICATED");
    });

  await signedIn.agent.post("/api/auth/sign-out").send({}).expect(200);
  await signedIn.agent.get("/api/v1/me").expect(401);
});

test("client-side Better Auth profile update cannot change role or status", async () => {
  const email = uniqueEmail("profile");
  const { agent, user } = await signUp(ctx.app, { name: "Pat Profile", email });

  const response = await agent
    .post("/api/auth/update-user")
    .send({ name: "Pat Renamed", role: "admin", status: "suspended" });

  assert.ok([200, 400, 403].includes(response.status), `status ${response.status}`);

  const stored = await ctx.collections.get("users").findOne({ _id: new ObjectId(user.id) });
  assert.equal(stored.role, "buyer");
  assert.equal(stored.status, "active");
});

test("expired sessions are rejected", async () => {
  const { agent, user } = await signUp(ctx.app, {
    name: "Eve Expired",
    email: uniqueEmail("expired"),
  });

  await ctx.collections
    .get("sessions")
    .updateMany(
      { userId: new ObjectId(user.id) },
      { $set: { expiresAt: new Date(Date.now() - 60_000) } },
    );

  const response = await agent.get("/api/v1/me");
  assert.equal(response.status, 401, JSON.stringify(response.body));
});

test("admin suspension revokes sessions, blocks sign-in, and guards self-promotion", async () => {
  const admin = await createAdmin(ctx);
  const buyer = await signUp(ctx.app, { name: "Bob Buyer", email: uniqueEmail("buyer") });

  await buyer.agent.get("/api/v1/me").expect(200);

  // Buyers cannot use admin endpoints or read other users' records.
  await buyer.agent.get("/api/v1/users").expect(403);
  await buyer.agent.patch(`/api/v1/users/${buyer.user.id}`).send({ role: "admin" }).expect(403);

  // Admins cannot promote themselves or anyone else to admin through the API.
  const selfPromote = await admin.agent
    .patch(`/api/v1/users/${admin.user.id}`)
    .send({ role: "seller" });
  assert.equal(selfPromote.status, 403);
  assert.equal(selfPromote.body.error.code, "SELF_MODIFICATION_FORBIDDEN");

  const grantAdmin = await admin.agent
    .patch(`/api/v1/users/${buyer.user.id}`)
    .send({ role: "admin" });
  assert.equal(grantAdmin.status, 403);
  assert.equal(grantAdmin.body.error.code, "ROLE_NOT_ALLOWED");

  // Suspending an admin is blocked.
  const suspendAdmin = await admin.agent
    .patch(`/api/v1/users/${admin.user.id}`)
    .send({ status: "suspended", suspensionReason: "Should fail" });
  assert.equal(suspendAdmin.status, 403);

  // Suspending a buyer revokes existing sessions immediately.
  const suspended = await admin.agent
    .patch(`/api/v1/users/${buyer.user.id}`)
    .send({ status: "suspended", suspensionReason: "Repeated policy violations" })
    .expect(200);
  assert.equal(suspended.body.data.status, "suspended");

  const afterSuspend = await buyer.agent.get("/api/v1/me");
  assert.equal(afterSuspend.status, 401, JSON.stringify(afterSuspend.body));

  const remainingSessions = await ctx.collections
    .get("sessions")
    .countDocuments({ userId: new ObjectId(buyer.user.id) });
  assert.equal(remainingSessions, 0);

  const blockedSignIn = await signIn(ctx.app, {
    email: buyer.user.email,
    password: buyer.password,
  });
  assert.ok(
    [401, 403].includes(blockedSignIn.response.status),
    `status ${blockedSignIn.response.status}`,
  );

  // Direct database suspension (without deleting sessions) still blocks API access.
  const direct = await signUp(ctx.app, { name: "Dana Direct", email: uniqueEmail("direct") });
  await ctx.collections
    .get("users")
    .updateOne({ _id: new ObjectId(direct.user.id) }, { $set: { status: "suspended" } });

  const directResponse = await direct.agent.get("/api/v1/me");
  assert.equal(directResponse.status, 403);
  assert.equal(directResponse.body.error.code, "ACCOUNT_SUSPENDED");

  // Reactivation lets the buyer sign in again.
  await admin.agent.patch(`/api/v1/users/${buyer.user.id}`).send({ status: "active" }).expect(200);
  const reactivated = await signIn(ctx.app, {
    email: buyer.user.email,
    password: buyer.password,
  });
  assert.equal(reactivated.response.status, 200);
  await reactivated.agent.get("/api/v1/me").expect(200);
});

test("admin user management supports listing, creating, and filtering users", async () => {
  const admin = await createAdmin(ctx);

  const created = await admin.agent
    .post("/api/v1/users")
    .send({ email: uniqueEmail("ops-seller"), name: "Ops Seller", role: "seller" })
    .expect(201);
  assert.equal(created.body.data.role, "seller");

  const filtered = await admin.agent.get("/api/v1/users?role=seller&q=Ops").expect(200);
  assert.ok(filtered.body.data.some((user) => user.id === created.body.data.id));

  await admin.agent.get(`/api/v1/users/${created.body.data.id}`).expect(200);

  await admin.agent
    .patch(`/api/v1/users/${created.body.data.id}`)
    .send({ name: "Ops Seller Renamed" })
    .expect(200);
});
