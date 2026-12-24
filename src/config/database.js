import { MongoClient } from "mongodb";
import { ApiError } from "../lib/api-error.js";
import { logger } from "../lib/logger.js";
import { env } from "./env.js";

const CONNECTION_TIMEOUT_MS = 10000;
const PING_TIMEOUT_MS = 5000;

let client = null;
let database = null;
let connectionPromise = null;
let status = env.MONGODB_URI ? "disconnected" : "not_configured";

function errorMetadata(error) {
  return {
    errorName: error instanceof Error ? error.name : "UnknownError",
    errorCode:
      typeof error?.code === "string" || typeof error?.code === "number" ? error.code : null,
  };
}

export async function connectToDatabase() {
  if (!env.MONGODB_URI) {
    status = "not_configured";
    throw new Error("MONGODB_URI is not configured.");
  }

  if (status === "connected" && database) {
    return database;
  }

  if (connectionPromise) {
    return connectionPromise;
  }

  status = "connecting";

  connectionPromise = (async () => {
    const nextClient = new MongoClient(env.MONGODB_URI, {
      appName: "pixelmart-api",
      connectTimeoutMS: CONNECTION_TIMEOUT_MS,
      serverSelectionTimeoutMS: CONNECTION_TIMEOUT_MS,
      maxPoolSize: 10,
    });

    try {
      await nextClient.connect();
      const nextDatabase = nextClient.db(env.MONGODB_DB_NAME);
      await nextDatabase.command({ ping: 1 });

      client = nextClient;
      database = nextDatabase;
      status = "connected";

      logger.info(
        { event: "database.connected", database: env.MONGODB_DB_NAME },
        "MongoDB connection ready.",
      );

      return database;
    } catch (error) {
      status = "disconnected";
      await nextClient.close().catch(() => undefined);
      logger.warn(
        { event: "database.connect_failed", ...errorMetadata(error) },
        "MongoDB connection attempt failed.",
      );
      throw error;
    } finally {
      connectionPromise = null;
    }
  })();

  return connectionPromise;
}

export async function checkDatabaseHealth() {
  if (!env.MONGODB_URI) {
    return { status: "not_configured", ok: false };
  }

  if (!client || !database || status === "connecting") {
    return { status: status === "connecting" ? "disconnected" : status, ok: false };
  }

  let timeoutId;

  try {
    await Promise.race([
      database.command({ ping: 1 }),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("MongoDB ping timed out.")), PING_TIMEOUT_MS);
        timeoutId.unref?.();
      }),
    ]);

    status = "connected";
    return { status: "connected", ok: true };
  } catch (error) {
    status = "disconnected";
    logger.warn(
      { event: "database.health_failed", ...errorMetadata(error) },
      "MongoDB health check failed.",
    );
    return { status: "disconnected", ok: false };
  } finally {
    clearTimeout(timeoutId);
  }
}

export function getDatabase() {
  if (!database) {
    throw new ApiError(503, "DATABASE_UNAVAILABLE", "Database is not available.");
  }

  return database;
}

export function getCollection(name) {
  return getDatabase().collection(name);
}

export function getMongoClient() {
  if (!client) {
    throw new ApiError(503, "DATABASE_UNAVAILABLE", "Database is not available.");
  }

  return client;
}

export async function closeDatabase() {
  const activeClient = client;

  client = null;
  database = null;
  connectionPromise = null;
  status = env.MONGODB_URI ? "disconnected" : "not_configured";

  if (activeClient) {
    await activeClient.close();
  }
}
