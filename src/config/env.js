import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  IMGBB_DEFAULT_BASE_URL,
  IMGBB_DEFAULT_TIMEOUT_MS,
  imgbbConfigValidationIssues,
} from "../lib/storage/imgbb-config.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));

function normalizedNodeEnv(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Local `.env` files are for local development only. Tests, production runs, and hosted
// Vercel deployments get their configuration from the process environment; loading a
// checked-out `.env` there could inject local secrets or flip NODE_ENV to development.
// Surrounding whitespace is ignored when deciding so a value like " production" still
// behaves as production here (the schema reports invalid values after trimming).
const startupNodeEnv = normalizedNodeEnv(process.env.NODE_ENV);
const isVercelDeployment = process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV);
if (startupNodeEnv !== "test" && startupNodeEnv !== "production" && !isVercelDeployment) {
  dotenv.config({
    path: path.resolve(currentDir, "../../.env"),
    quiet: true,
  });
}

// Default private media root lives inside apps/api so it never lands in the web bundle.
const DEFAULT_UPLOAD_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.storage",
);

const DEV_AUTH_SECRET = "pixelmart-development-only-auth-secret-change-before-production-0000";

const mongodbUriSchema = z
  .string()
  .trim()
  .refine((value) => /^mongodb(\+srv)?:\/\//.test(value), {
    message: "must start with mongodb:// or mongodb+srv://",
  });

const originSchema = z
  .string()
  .trim()
  .refine((value) => {
    try {
      const protocol = new URL(value).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "must use http:// or https://")
  .transform((value) => new URL(value).origin);

const optionalTextSchema = z
  .union([z.literal(""), z.string().trim().min(1).max(512)])
  .optional()
  .transform((value) => (value ? value : undefined));

// Deployment platforms and copy/paste sometimes leave surrounding whitespace. Trim it before
// strict enum validation so " production" is accepted while "prod", "Production", and "" fail.
const nodeEnvSchema = z
  .preprocess(
    (value) => (typeof value === "string" ? value.trim() : value),
    z.enum(["development", "test", "production"]),
  )
  .default("development");

const vercelEnvSchema = z.enum(["production", "preview", "development"]);

const storageDriverSchema = z
  .preprocess(
    (value) => (typeof value === "string" ? value.trim() : value),
    z.enum(["local", "imgbb"]),
  )
  .default("local");

const envSchema = z
  .object({
    NODE_ENV: nodeEnvSchema,
    // Read-only system variable Vercel injects into every deployment (absent elsewhere).
    VERCEL_ENV: vercelEnvSchema.optional(),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    // Required explicitly in production; defaults to the local dev web origin otherwise.
    CLIENT_ORIGIN: originSchema.optional(),
    // Public web origin used for browser redirects after hosted payment callbacks.
    CLIENT_URL: originSchema.optional(),
    // Public API origin SSLCommerz calls back (success/fail/cancel/IPN URLs).
    SERVER_URL: originSchema.optional(),
    // Public origin the browser uses to reach /api/auth/* (same-origin Next.js rewrite in this app).
    BETTER_AUTH_URL: originSchema.optional(),
    BETTER_AUTH_SECRET: z
      .union([z.literal(""), z.string().trim().min(32).max(256)])
      .optional()
      .transform((value) => (value ? value : undefined)),
    GOOGLE_CLIENT_ID: optionalTextSchema,
    GOOGLE_CLIENT_SECRET: optionalTextSchema,
    // SSLCommerz hosted checkout. Required in production; 503 PAYMENT_NOT_CONFIGURED otherwise.
    SSLCOMMERZ_STORE_ID: optionalTextSchema,
    SSLCOMMERZ_STORE_PASSWORD: optionalTextSchema,
    SSLCOMMERZ_IS_LIVE: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    // Optional gateway origin override (tests/fake gateway only; defaults to the official sandbox/live host).
    SSLCOMMERZ_BASE_URL: originSchema.optional(),
    // AI product discovery. "auto" uses OpenAI-compatible chat completions when a key is
    // configured and a deterministic local recommender otherwise. Keys never leave the API.
    AI_PROVIDER: z.enum(["auto", "openai", "heuristic"]).default("auto"),
    AI_API_KEY: z
      .union([z.literal(""), z.string().trim().min(1).max(512)])
      .optional()
      .transform((value) => (value ? value : undefined)),
    AI_BASE_URL: z
      .union([z.literal(""), z.string().trim().url()])
      .optional()
      .transform((value) => (value ? value.replace(/\/+$/, "") : undefined)),
    AI_MODEL: z.string().trim().min(1).max(120).default("gpt-4o-mini"),
    AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(12000),
    AI_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1000).default(12),
    AI_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    // Public catalog reads and checkout/order writes (per IP and per buyer respectively).
    CATALOG_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).default(600),
    CATALOG_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    CHECKOUT_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10_000).default(60),
    CHECKOUT_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    MONGODB_URI: z
      .union([z.literal(""), mongodbUriSchema])
      .optional()
      .transform((value) => (value ? value : undefined)),
    MONGODB_DB_NAME: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]+$/, "must contain only letters, numbers, underscores, or hyphens")
      .default("pixelmart"),
    PLATFORM_CURRENCY: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, "must be a 3-letter ISO 4217 currency code")
      .transform((value) => value.toUpperCase())
      .default("USD"),
    // Product image driver: local disk for development/tests, ImgBB in production.
    // Private digital product files always remain on local UPLOAD_DIR storage.
    STORAGE_DRIVER: storageDriverSchema,
    // Local storage root used for private files and local development images.
    UPLOAD_DIR: optionalTextSchema,
    // Server-only ImgBB product image hosting. Never expose via NEXT_PUBLIC_*.
    IMGBB_API_KEY: optionalTextSchema,
    // Official origin by default; tests may point at a local fake ImgBB server.
    IMGBB_BASE_URL: optionalTextSchema,
    IMGBB_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(IMGBB_DEFAULT_TIMEOUT_MS),
  })
  .superRefine((value, context) => {
    const isProduction = value.NODE_ENV === "production";
    const addIssue = (field, message) => {
      context.addIssue({ code: "custom", path: [field], message });
    };

    // A Vercel production deployment must never fall back to development defaults.
    if (value.VERCEL_ENV === "production" && value.NODE_ENV !== "production") {
      addIssue("NODE_ENV", "must be production when VERCEL_ENV=production");
    }

    if (isProduction && !value.MONGODB_URI) {
      addIssue("MONGODB_URI", "is required when NODE_ENV=production");
    }

    if (isProduction && !value.BETTER_AUTH_SECRET) {
      addIssue("BETTER_AUTH_SECRET", "is required when NODE_ENV=production");
    } else if (isProduction && value.BETTER_AUTH_SECRET === DEV_AUTH_SECRET) {
      addIssue("BETTER_AUTH_SECRET", "must not use the development default in production");
    }

    if (isProduction && !value.CLIENT_ORIGIN) {
      addIssue("CLIENT_ORIGIN", "is required when NODE_ENV=production");
    }

    if (isProduction && !value.CLIENT_URL) {
      addIssue("CLIENT_URL", "is required when NODE_ENV=production");
    }

    if (isProduction && !value.SERVER_URL) {
      addIssue("SERVER_URL", "is required when NODE_ENV=production");
    }

    if (isProduction && !value.BETTER_AUTH_URL) {
      addIssue("BETTER_AUTH_URL", "is required when NODE_ENV=production");
    }

    if (isProduction && value.STORAGE_DRIVER !== "imgbb") {
      addIssue("STORAGE_DRIVER", "must be imgbb when NODE_ENV=production");
    }

    // ImgBB credentials are required whenever selected, and all provided ImgBB
    // fields are format-checked even in development so malformed configuration
    // fails fast without logging values.
    for (const issue of imgbbConfigValidationIssues(value, {
      required: value.STORAGE_DRIVER === "imgbb",
    })) {
      addIssue(issue.field, issue.message);
    }

    if (isProduction && !value.SSLCOMMERZ_STORE_ID) {
      addIssue("SSLCOMMERZ_STORE_ID", "is required when NODE_ENV=production");
    }

    if (isProduction && !value.SSLCOMMERZ_STORE_PASSWORD) {
      addIssue("SSLCOMMERZ_STORE_PASSWORD", "is required when NODE_ENV=production");
    }

    if (isProduction) {
      for (const field of ["CLIENT_ORIGIN", "CLIENT_URL", "SERVER_URL", "BETTER_AUTH_URL"]) {
        const origin = value[field];
        if (origin && !hasProtocol(origin, "https:")) {
          addIssue(field, "must use https:// when NODE_ENV=production");
        }
      }

      if (
        value.CLIENT_ORIGIN &&
        value.CLIENT_URL &&
        hasProtocol(value.CLIENT_URL, "https:") &&
        value.CLIENT_URL !== value.CLIENT_ORIGIN
      ) {
        addIssue("CLIENT_URL", "must match CLIENT_ORIGIN when NODE_ENV=production");
      }

      if (
        value.CLIENT_ORIGIN &&
        value.BETTER_AUTH_URL &&
        hasProtocol(value.BETTER_AUTH_URL, "https:") &&
        value.BETTER_AUTH_URL !== value.CLIENT_ORIGIN
      ) {
        addIssue("BETTER_AUTH_URL", "must match CLIENT_ORIGIN when NODE_ENV=production");
      }
    }

    if (
      value.SSLCOMMERZ_BASE_URL &&
      isProduction &&
      !hasProtocol(value.SSLCOMMERZ_BASE_URL, "https:")
    ) {
      addIssue("SSLCOMMERZ_BASE_URL", "must use https:// when NODE_ENV=production");
    }

    if (value.AI_BASE_URL && isProduction && !hasProtocol(value.AI_BASE_URL, "https:")) {
      addIssue("AI_BASE_URL", "must use https:// when NODE_ENV=production");
    }

    if (isProduction && value.AI_PROVIDER !== "heuristic" && !value.AI_API_KEY) {
      addIssue("AI_API_KEY", "is required when NODE_ENV=production unless AI_PROVIDER=heuristic");
    }

    // Production image uploads must target the official ImgBB HTTPS API.
    const imgbbBaseUrl = value.IMGBB_BASE_URL;
    if (imgbbBaseUrl) {
      let parsedImgbbUrl = null;
      try {
        parsedImgbbUrl = new URL(imgbbBaseUrl);
      } catch {
        parsedImgbbUrl = null;
      }

      if (parsedImgbbUrl) {
        if (isProduction && parsedImgbbUrl.protocol !== "https:") {
          addIssue("IMGBB_BASE_URL", "must use https:// when NODE_ENV=production");
        }
        if (
          isProduction &&
          (parsedImgbbUrl.origin !== "https://api.imgbb.com" || imgbbBaseUrl !== "https://api.imgbb.com")
        ) {
          addIssue(
            "IMGBB_BASE_URL",
            "must be https://api.imgbb.com when NODE_ENV=production",
          );
        }
      }
    }

    const hasGoogleId = Boolean(value.GOOGLE_CLIENT_ID);
    const hasGoogleSecret = Boolean(value.GOOGLE_CLIENT_SECRET);
    if (hasGoogleId !== hasGoogleSecret) {
      addIssue(
        hasGoogleId ? "GOOGLE_CLIENT_SECRET" : "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured together",
      );
    }
  });

function hasProtocol(value, protocol) {
  if (typeof value !== "string" || !value) {
    return false;
  }

  try {
    return new URL(value).protocol === protocol;
  } catch {
    return false;
  }
}

function formatIssues(issues) {
  return issues
    .map((issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`)
    .join("; ");
}

/**
 * Parses and validates an environment source. Exported so production hardening
 * rules can be unit-tested without mutating the live process environment.
 */
export function parseEnv(source) {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    // Never include raw environment values or connection strings in startup errors.
    throw new Error(`Invalid environment configuration: ${formatIssues(result.error.issues)}`);
  }

  const data = result.data;
  const clientOrigin = data.CLIENT_ORIGIN ?? "http://localhost:3000";

  return Object.freeze({
    ...data,
    CLIENT_ORIGIN: clientOrigin,
    CLIENT_URL: data.CLIENT_URL ?? clientOrigin,
    SERVER_URL: data.SERVER_URL ?? `http://localhost:${data.PORT}`,
    BETTER_AUTH_URL: data.BETTER_AUTH_URL ?? clientOrigin,
    BETTER_AUTH_SECRET:
      data.BETTER_AUTH_SECRET ?? (data.NODE_ENV === "production" ? undefined : DEV_AUTH_SECRET),
    AI_BASE_URL: data.AI_BASE_URL ?? "https://api.openai.com/v1",
    IMGBB_BASE_URL: data.IMGBB_BASE_URL ?? IMGBB_DEFAULT_BASE_URL,
    UPLOAD_DIR: path.resolve(data.UPLOAD_DIR ?? DEFAULT_UPLOAD_DIR),
  });
}

export const env = parseEnv(process.env);
