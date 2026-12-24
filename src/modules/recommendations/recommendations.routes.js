import { Router } from "express";
import { env } from "../../config/env.js";
import { createRateLimiter } from "../../middleware/rate-limit.js";
import { validate } from "../../middleware/validate.js";
import * as recommendationsController from "./recommendations.controller.js";
import { recommendationRequestSchema } from "./recommendations.schemas.js";

const recommendationsRouter = Router();

const recommendationRateLimiter = createRateLimiter({
  windowMs: env.AI_RATE_LIMIT_WINDOW_MS,
  max: env.AI_RATE_LIMIT_MAX,
  keyPrefix: "ai-recommendations",
});

// Public product discovery: no session required, but rate limited and strictly validated.
recommendationsRouter.post(
  "/",
  recommendationRateLimiter,
  validate({ body: recommendationRequestSchema }),
  recommendationsController.recommendProducts,
);

export default recommendationsRouter;
