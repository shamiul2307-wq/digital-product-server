import { createServer } from "node:http";
import app from "./app.js";
import { closeDatabase, connectToDatabase } from "./config/database.js";
import { env } from "./config/env.js";
import { initializeDatabase } from "./db/setup.js";
import { resetAuth } from "./lib/auth.js";
import { ensureStorageReady } from "./lib/file-storage.js";
import { logger } from "./lib/logger.js";
import { markRuntimeReady } from "./lib/runtime.js";

const DATABASE_RETRY_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

let schemaReady = false;

async function ensureDatabase() {
  if (schemaReady) {
    return;
  }

  await connectToDatabase();
  await initializeDatabase();
  schemaReady = true;
}

async function start() {
  // Fail closed on an unwritable upload root in production; warn elsewhere.
  try {
    await ensureStorageReady();
  } catch (error) {
    if (env.NODE_ENV === "production") {
      throw error;
    }

    logger.warn(
      { event: "storage.startup_degraded" },
      "Private upload storage is not ready; readiness remains unavailable until it is writable.",
    );
  }

  try {
    await ensureDatabase();
  } catch (error) {
    if (env.NODE_ENV === "production") {
      throw error;
    }

    logger.warn(
      { event: "database.startup_degraded" },
      "API will start without MongoDB; readiness remains unavailable until it connects.",
    );
  }

  // This process owns startup and development-mode retries; request-time lazy
  // initialization only applies when app.js is invoked directly (serverless).
  markRuntimeReady();

  const server = createServer(app);
  let retryTimer = null;
  let shuttingDown = false;

  if (env.MONGODB_URI && env.NODE_ENV !== "production") {
    retryTimer = setInterval(() => {
      void ensureDatabase()
        .then(() => resetAuth())
        .catch(() => undefined);
    }, DATABASE_RETRY_MS);
    retryTimer.unref();
  }

  async function shutdown(signal) {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    logger.info({ event: "server.stopping", signal }, "Shutting down PixelMart API.");

    if (retryTimer) {
      clearInterval(retryTimer);
    }

    const forceTimer = setTimeout(() => {
      logger.error({ event: "server.force_shutdown" }, "Graceful shutdown timed out.");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    server.close((error) => {
      clearTimeout(forceTimer);

      void closeDatabase()
        .catch(() => undefined)
        .finally(() => {
          if (error) {
            logger.error(
              { event: "server.close_failed", errorName: error.name },
              "Server close failed.",
            );
            process.exitCode = 1;
          }
        });
    });
  }

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(env.PORT);
  });

  logger.info(
    { event: "server.started", port: env.PORT, environment: env.NODE_ENV },
    "PixelMart API listening.",
  );

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

start().catch((error) => {
  logger.fatal(
    {
      event: "server.start_failed",
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorCode:
        typeof error?.code === "string" || typeof error?.code === "number" ? error.code : null,
    },
    "PixelMart API failed to start.",
  );
  process.exitCode = 1;
});
