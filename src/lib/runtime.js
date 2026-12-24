import { connectToDatabase } from "../config/database.js";
import { initializeDatabase } from "../db/setup.js";
import { ApiError } from "./api-error.js";
import { resetAuth } from "./auth.js";
import { ensureStorageReady } from "./file-storage.js";
import { logger } from "./logger.js";

let readyPromise = null;

async function initializeRuntime() {
  await ensureStorageReady();
  await connectToDatabase();
  await initializeDatabase();
  resetAuth();
}

/**
 * Serverless platforms (for example Vercel's Express preset) invoke the exported
 * Express app directly instead of `server.js`, so the first request must establish
 * private storage, MongoDB, schema/indexes, and Better Auth before route handlers run.
 * A successful initialization is cached for the life of the process; a failed attempt
 * is cleared so the next request can retry instead of caching the rejection forever.
 */
export function ensureRuntimeReady() {
  if (!readyPromise) {
    readyPromise = initializeRuntime().catch((error) => {
      readyPromise = null;
      logger.error(
        {
          event: "runtime.initialization_failed",
          errorName: error instanceof Error ? error.name : "UnknownError",
          errorCode:
            typeof error?.code === "string" || typeof error?.code === "number" ? error.code : null,
        },
        "API runtime initialization failed.",
      );
      throw new ApiError(503, "SERVICE_UNAVAILABLE", "Service is temporarily unavailable.");
    });
  }

  return readyPromise;
}

/**
 * Marks runtime initialization as owned by the long-running server bootstrap in
 * `server.js` (including its development-mode retry handling).
 */
export function markRuntimeReady() {
  readyPromise = Promise.resolve();
}
