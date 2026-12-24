import { Router } from "express";
import { idParamsSchema } from "../../schemas/common.js";
import { verifyAdmin, verifyToken } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import * as reviewsController from "./reviews.controller.js";
import {
  listReviewsQuerySchema,
  recentReviewsQuerySchema,
  updateReviewSchema,
} from "./reviews.schemas.js";

const reviewsRouter = Router();

reviewsRouter.get(
  "/recent",
  validate({ query: recentReviewsQuerySchema }),
  reviewsController.listRecentReviews,
);
reviewsRouter.get(
  "/",
  verifyAdmin,
  validate({ query: listReviewsQuerySchema }),
  reviewsController.listReviews,
);
reviewsRouter.patch(
  "/:id",
  verifyToken,
  validate({ params: idParamsSchema, body: updateReviewSchema }),
  reviewsController.updateReview,
);
reviewsRouter.delete(
  "/:id",
  verifyToken,
  validate({ params: idParamsSchema }),
  reviewsController.deleteReview,
);

export default reviewsRouter;
