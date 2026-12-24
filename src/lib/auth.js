import { ObjectId } from "mongodb";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { toNodeHandler } from "better-auth/node";
import { bearer } from "better-auth/plugins";
import { getDatabase, getMongoClient } from "../config/database.js";
import { env } from "../config/env.js";
import { COLLECTIONS } from "../db/collections.js";

export const ROLES = Object.freeze(["admin", "seller", "buyer"]);

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
export const SESSION_UPDATE_AGE_SECONDS = 60 * 60 * 24;

const PASSWORD_MIN_LENGTH = 6;
const PASSWORD_MAX_LENGTH = 128;
const PASSWORD_POLICY_MESSAGE =
  "Password must be 6–128 characters long and include at least one uppercase and one lowercase letter.";

// Email verification and password reset are intentionally not part of this product.
export const DISABLED_AUTH_PATHS = Object.freeze([
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",
  "/send-verification-email",
  "/verify-email",
]);

const DISABLED_AUTH_PREFIXES = Object.freeze([
  "/request-password-reset",
  "/reset-password",
  "/send-verification-email",
  "/verify-email",
]);

export function isGoogleConfigured(config = env) {
  return Boolean(config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET);
}

export function isDisabledAuthPath(pathname) {
  return DISABLED_AUTH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function assertPasswordPolicy(password) {
  if (
    typeof password !== "string" ||
    password.length < PASSWORD_MIN_LENGTH ||
    password.length > PASSWORD_MAX_LENGTH ||
    !/[a-z]/.test(password) ||
    !/[A-Z]/.test(password)
  ) {
    throw new APIError("BAD_REQUEST", {
      code: "PASSWORD_POLICY_VIOLATION",
      message: PASSWORD_POLICY_MESSAGE,
    });
  }
}

/**
 * Pure option factory so the auth wiring can be unit-tested without a running API.
 * All identity defaults are forced server-side; clients can never choose a role.
 */
export function buildAuthOptions({ db, client, config = env }) {
  const users = db.collection(COLLECTIONS.users);
  const googleEnabled = isGoogleConfigured(config);

  return {
    appName: "PixelMart",
    baseURL: config.BETTER_AUTH_URL,
    basePath: "/api/auth",
    secret: config.BETTER_AUTH_SECRET,
    trustedOrigins: [config.CLIENT_ORIGIN],
    database: mongodbAdapter(db, {
      client,
      usePlural: true,
      // Standalone MongoDB (used by the test runner) cannot run multi-document transactions.
      transaction: config.NODE_ENV !== "test",
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      requireEmailVerification: false,
      autoSignIn: true,
    },
    socialProviders: googleEnabled
      ? {
          google: {
            clientId: config.GOOGLE_CLIENT_ID,
            clientSecret: config.GOOGLE_CLIENT_SECRET,
          },
        }
      : {},
    user: {
      additionalFields: {
        role: { type: "string", required: false, defaultValue: "buyer", input: false },
        status: { type: "string", required: false, defaultValue: "active", input: false },
        suspendedAt: { type: "date", required: false, defaultValue: null, input: false },
        suspensionReason: { type: "string", required: false, defaultValue: null, input: false },
      },
    },
    session: {
      expiresIn: SESSION_TTL_SECONDS,
      updateAge: SESSION_UPDATE_AGE_SECONDS,
    },
    advanced: {
      cookiePrefix: "pixelmart",
      useSecureCookies: config.NODE_ENV === "production",
    },
    rateLimit: {
      // Also protect credential endpoints while running locally/test.
      enabled: config.NODE_ENV === "production",
    },
    // Verifies signed session tokens from `Authorization: Bearer <token>`
    // (the token is returned in the `set-auth-token` response header on sign-in).
    // Unsigned tokens are rejected; the session is still validated in MongoDB.
    plugins: [bearer({ requireSignature: true })],
    disabledPaths: [...DISABLED_AUTH_PATHS],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/sign-up/email") {
          assertPasswordPolicy(ctx.body?.password);
        } else if (ctx.path === "/change-password") {
          assertPasswordPolicy(ctx.body?.newPassword);
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: {
              ...user,
              // Never trust sign-up payloads or OAuth profiles for authorization fields.
              role: "buyer",
              status: "active",
              suspendedAt: null,
              suspensionReason: null,
              emailVerified: false,
            },
          }),
        },
        update: {
          before: async (user) => {
            if (
              user.role !== undefined ||
              user.status !== undefined ||
              user.suspendedAt !== undefined ||
              user.suspensionReason !== undefined ||
              user.emailVerified !== undefined
            ) {
              throw new APIError("FORBIDDEN", {
                code: "FORBIDDEN",
                message: "Role and account status can only be changed by the platform.",
              });
            }
          },
        },
      },
      session: {
        create: {
          before: async (session, context) => {
            const rawUserId = String(session.userId ?? "");

            if (!ObjectId.isValid(rawUserId)) {
              throw new APIError("UNAUTHORIZED", {
                code: "UNAUTHENTICATED",
                message: "Authentication is required.",
              });
            }

            // Resolve the account through Better Auth's internal adapter so the
            // lookup runs on the active transaction. Sign-up creates the user and
            // the first session in one transaction (outside tests); the outer
            // database handle cannot see that uncommitted user yet.
            const internalAdapter = context?.context?.internalAdapter;
            const user =
              typeof internalAdapter?.findUserById === "function"
                ? await internalAdapter.findUserById(rawUserId)
                : await users.findOne(
                    { _id: new ObjectId(rawUserId) },
                    { projection: { status: 1 } },
                  );

            if (!user) {
              throw new APIError("UNAUTHORIZED", {
                code: "UNAUTHENTICATED",
                message: "Authentication is required.",
              });
            }

            if (user.status !== "active") {
              throw new APIError("FORBIDDEN", {
                code: "ACCOUNT_SUSPENDED",
                message: "This account has been suspended.",
              });
            }
          },
        },
      },
    },
  };
}

let cachedAuth = null;
let cachedNodeHandler = null;

function createAuthInstance() {
  const db = getDatabase();
  const client = getMongoClient();

  if (!cachedAuth || cachedAuth.db !== db || cachedAuth.client !== client) {
    cachedAuth = {
      db,
      client,
      auth: betterAuth(buildAuthOptions({ db, client, config: env })),
    };
    cachedNodeHandler = null;
  }

  return cachedAuth.auth;
}

export function getAuth() {
  return createAuthInstance();
}

export function getAuthNodeHandler() {
  const auth = getAuth();

  if (!cachedNodeHandler || cachedNodeHandler.auth !== auth) {
    cachedNodeHandler = { auth, handler: toNodeHandler(auth) };
  }

  return cachedNodeHandler.handler;
}

/** Drops cached instances so a reconnected MongoDB client is picked up cleanly. */
export function resetAuth() {
  cachedAuth = null;
  cachedNodeHandler = null;
}
