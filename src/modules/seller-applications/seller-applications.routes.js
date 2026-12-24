import { Router } from "express";
import { idParamsSchema } from "../../schemas/common.js";
import { verifyAdmin, verifyBuyer, verifyToken } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import * as sellerApplicationsController from "./seller-applications.controller.js";
import {
  createSellerApplicationSchema,
  listSellerApplicationsQuerySchema,
  reviewSellerApplicationSchema,
  updateSellerApplicationSchema,
} from "./seller-applications.schemas.js";

const sellerApplicationsRouter = Router();

sellerApplicationsRouter.post(
  "/",
  verifyBuyer,
  validate({ body: createSellerApplicationSchema }),
  sellerApplicationsController.createSellerApplication,
);
sellerApplicationsRouter.get(
  "/mine",
  verifyToken,
  sellerApplicationsController.getMySellerApplication,
);
sellerApplicationsRouter.get(
  "/",
  verifyAdmin,
  validate({ query: listSellerApplicationsQuerySchema }),
  sellerApplicationsController.listSellerApplications,
);
sellerApplicationsRouter.post(
  "/:id/review",
  verifyAdmin,
  validate({ params: idParamsSchema, body: reviewSellerApplicationSchema }),
  sellerApplicationsController.reviewSellerApplication,
);
sellerApplicationsRouter.get(
  "/:id",
  verifyToken,
  validate({ params: idParamsSchema }),
  sellerApplicationsController.getSellerApplication,
);
sellerApplicationsRouter.patch(
  "/:id",
  verifyBuyer,
  validate({ params: idParamsSchema, body: updateSellerApplicationSchema }),
  sellerApplicationsController.updateSellerApplication,
);

export default sellerApplicationsRouter;
