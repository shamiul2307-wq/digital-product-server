import { env } from "./config/env.js";
import { logger } from "./lib/logger.js";

// Foundation worker entry point. Queue consumers are added in later stages.
logger.info(
  { event: "worker.started", environment: env.NODE_ENV },
  "PixelMart worker started; no job consumers are registered yet.",
);

const keepAlive = setInterval(() => undefined, 60_000);

function stop(signal) {
  clearInterval(keepAlive);
  logger.info({ event: "worker.stopped", signal }, "PixelMart worker stopped.");
}

process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));
