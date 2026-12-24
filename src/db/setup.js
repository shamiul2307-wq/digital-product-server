import { getDatabase } from "../config/database.js";
import { logger } from "../lib/logger.js";
import { collectionDefinitions } from "./schema.js";

/**
 * Creates/updates collection validators and ensures every declared index exists.
 * Safe to run repeatedly (startup and tests); in production this belongs in the
 * controlled migration step before new API/worker versions start.
 */
export async function initializeDatabase() {
  const db = getDatabase();
  const existing = await db.listCollections({}, { nameOnly: true }).toArray();
  const existingNames = new Set(existing.map((collection) => collection.name));

  for (const definition of collectionDefinitions) {
    const validator = { $jsonSchema: definition.validator };

    if (existingNames.has(definition.name)) {
      await db.command({
        collMod: definition.name,
        validator,
        validationLevel: "strict",
        validationAction: "error",
      });
    } else {
      await db.createCollection(definition.name, {
        validator,
        validationLevel: "strict",
        validationAction: "error",
      });
    }

    if (definition.indexes.length > 0) {
      await db.collection(definition.name).createIndexes(definition.indexes);
    }
  }

  logger.info(
    {
      event: "database.schema_ready",
      collections: collectionDefinitions.map((definition) => definition.name),
    },
    "MongoDB collections, validators, and indexes are ready.",
  );
}
