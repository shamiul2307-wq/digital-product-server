import { env } from "../config/env.js";
import { getAuthNodeHandler, isDisabledAuthPath, isGoogleConfigured } from "../lib/auth.js";
import { sendData } from "../lib/response.js";

/**
 * Public capability probe for the sign-in UI. Kept outside Better Auth so it
 * stays available even before the first auth request initializes the adapter.
 */
export function getAuthProviders(_req, res) {
  return sendData(res, 200, {
    emailPassword: true,
    google: isGoogleConfigured(env),
  });
}

/**
 * Forwards /api/auth/* to Better Auth's Node handler. Mounted before
 * express.json() because Better Auth reads the raw request stream itself.
 */
export function authGateway(req, res, next) {
  const pathname = String(req.originalUrl || req.url || "").split("?")[0];
  const relativePath = pathname.startsWith("/api/auth")
    ? pathname.slice("/api/auth".length) || "/"
    : pathname;

  if (isDisabledAuthPath(relativePath)) {
    res.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "Route not found.",
        requestId: req.id,
      },
    });
    return;
  }

  let handler;

  try {
    handler = getAuthNodeHandler();
  } catch (error) {
    next(error);
    return;
  }

  Promise.resolve(handler(req, res)).catch(next);
}
