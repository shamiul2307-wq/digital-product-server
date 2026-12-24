import { env } from "../config/env.js";
import { createRateLimiter } from "./rate-limit.js";

/** Public catalog browsing: generous per-IP budget to absorb normal filter/pagination traffic. */
export const catalogRateLimiter = createRateLimiter({
  windowMs: env.CATALOG_RATE_LIMIT_WINDOW_MS,
  max: env.CATALOG_RATE_LIMIT_MAX,
  keyPrefix: "catalog",
});

/**
 * Checkout quotes and order creation: keyed by the authenticated buyer (the
 * limiter runs after authentication) so one buyer cannot exhaust another's
 * budget by sharing an IP, with an IP fallback for unauthenticated calls.
 */
export const checkoutRateLimiter = createRateLimiter({
  windowMs: env.CHECKOUT_RATE_LIMIT_WINDOW_MS,
  max: env.CHECKOUT_RATE_LIMIT_MAX,
  keyPrefix: "checkout",
  keyGenerator: (req) => req.user?.id ?? req.ip ?? req.socket?.remoteAddress ?? "unknown",
});
