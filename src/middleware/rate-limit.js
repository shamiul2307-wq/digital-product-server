import { ApiError } from "../lib/api-error.js";

/**
 * Small in-process fixed-window rate limiter for public AI endpoints. This is
 * deliberately dependency-free and process-local; a shared store belongs in
 * the deployment layer if the API runs on multiple instances.
 */
export function createRateLimiter({ windowMs, max, keyPrefix = "rate", keyGenerator }) {
  const buckets = new Map();
  let lastCleanup = Date.now();

  return function rateLimiter(req, res, next) {
    const now = Date.now();

    if (now - lastCleanup > windowMs) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) {
          buckets.delete(key);
        }
      }
      lastCleanup = now;
    }

    const identity = keyGenerator
      ? keyGenerator(req)
      : (req.ip ?? req.socket?.remoteAddress ?? "unknown");
    const key = `${keyPrefix}:${identity}`;
    let bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, max - bucket.count);
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > max) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      next(new ApiError(429, "RATE_LIMITED", "Too many requests. Please wait and try again."));
      return;
    }

    next();
  };
}
