import { Router } from "express";
import { verifySeller } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import * as sellerController from "./seller.controller.js";
import {
  listSellerReviewsQuerySchema,
  listSellerSalesQuerySchema,
  updateSellerProfileSchema,
} from "./seller.schemas.js";

const sellerRouter = Router();

// Every seller tool requires an active account with the `seller` role. Pending
// and rejected applicants remain buyers, so they are rejected here with 403.
sellerRouter.use(verifySeller);

sellerRouter.get("/profile", sellerController.getProfile);
sellerRouter.patch(
  "/profile",
  validate({ body: updateSellerProfileSchema }),
  sellerController.updateProfile,
);
sellerRouter.get("/dashboard", sellerController.getDashboard);
sellerRouter.get(
  "/sales",
  validate({ query: listSellerSalesQuerySchema }),
  sellerController.listSales,
);
sellerRouter.get("/reports", sellerController.getReports);
sellerRouter.get(
  "/reviews",
  validate({ query: listSellerReviewsQuerySchema }),
  sellerController.listReviews,
);

export default sellerRouter;
