import { Router } from "express";
import { verifyBuyer } from "../../middleware/auth.js";
import { checkoutRateLimiter } from "../../middleware/rate-limits.js";
import { validate } from "../../middleware/validate.js";
import * as checkoutController from "./checkout.controller.js";
import { quoteCheckoutSchema } from "./checkout.schemas.js";

const checkoutRouter = Router();

checkoutRouter.post(
  "/quote",
  verifyBuyer,
  checkoutRateLimiter,
  validate({ body: quoteCheckoutSchema }),
  checkoutController.quote,
);

export default checkoutRouter;
