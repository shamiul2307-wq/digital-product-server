import { checkDatabaseHealth } from "../../config/database.js";
import { checkStorageHealth } from "../../lib/file-storage.js";
import { ensureRuntimeReady } from "../../lib/runtime.js";

function uptimeSeconds() {
  return Math.floor(process.uptime());
}

export function getLiveness(_req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    status: "ok",
    service: "pixelmart-api",
    timestamp: new Date().toISOString(),
    uptimeSeconds: uptimeSeconds(),
  });
}

export async function getReadiness(_req, res) {
  // Readiness probes may be the first request on a serverless cold start, so use them to
  // trigger lazy initialization; failures are reported through the checks below.
  await ensureRuntimeReady().catch(() => undefined);
  const [database, storage] = await Promise.all([checkDatabaseHealth(), checkStorageHealth()]);
  const ready = database.ok && storage.ok;

  res.setHeader("Cache-Control", "no-store");
  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "degraded",
    service: "pixelmart-api",
    checks: {
      mongodb: database.status,
      storage: storage.status,
    },
    timestamp: new Date().toISOString(),
    uptimeSeconds: uptimeSeconds(),
  });
}
