import { Router } from "express";
import { verifyBuyer } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import * as buyerController from "./buyer.controller.js";
import {
  buyerDownloadParamsSchema,
  listBuyerReviewsQuerySchema,
  updateBuyerProfileSchema,
} from "./buyer.schemas.js";

const buyerRouter = Router();

// Every buyer tool requires an active account with the `buyer` role.
buyerRouter.use(verifyBuyer);

buyerRouter.get("/dashboard", buyerController.getDashboard);
buyerRouter.get("/profile", buyerController.getProfile);
buyerRouter.patch(
  "/profile",
  validate({ body: updateBuyerProfileSchema }),
  buyerController.updateProfile,
);
buyerRouter.get(
  "/reviews",
  validate({ query: listBuyerReviewsQuerySchema }),
  buyerController.listReviews,
);
buyerRouter.get(
  "/downloads/:orderId/:productId/:fileId",
  validate({ params: buyerDownloadParamsSchema }),
  buyerController.downloadFile,
);

export default buyerRouter;
