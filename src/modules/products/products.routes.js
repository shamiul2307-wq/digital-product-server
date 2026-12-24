import express, { Router } from "express";
import { idParamsSchema } from "../../schemas/common.js";
import { MAX_FILE_BYTES } from "../../lib/upload-validation.js";
import { requireRole, verifyAdmin, verifyBuyer, verifySeller } from "../../middleware/auth.js";
import { catalogRateLimiter } from "../../middleware/rate-limits.js";
import { validate } from "../../middleware/validate.js";
import * as productsController from "./products.controller.js";
import * as reviewsController from "../reviews/reviews.controller.js";
import {
  createReviewSchema,
  listProductReviewsQuerySchema,
  productIdParamsSchema,
  productReviewParamsSchema,
} from "../reviews/reviews.schemas.js";
import {
  createProductSchema,
  fileParamsSchema,
  imageParamsSchema,
  listManagedProductsQuerySchema,
  listProductsQuerySchema,
  productSlugParamsSchema,
  reviewProductSchema,
  setFeaturedSchema,
  updateProductImageSchema,
  updateProductSchema,
} from "./products.schemas.js";

const productsRouter = Router();
const sellerOrAdmin = requireRole("seller", "admin");

// Raw binary uploads (no multipart): the file name travels URL-encoded in X-File-Name.
// Limit matches the largest accepted file; per-kind size limits are enforced after parsing.
const rawUpload = express.raw({ type: () => true, limit: MAX_FILE_BYTES });

// Public catalog.
productsRouter.get(
  "/",
  catalogRateLimiter,
  validate({ query: listProductsQuerySchema }),
  productsController.listProducts,
);

// Management routes are declared before /:slug so "manage" is never treated as a slug.
productsRouter.get(
  "/manage",
  sellerOrAdmin,
  validate({ query: listManagedProductsQuerySchema }),
  productsController.listManagedProducts,
);
productsRouter.post(
  "/",
  verifySeller,
  validate({ body: createProductSchema }),
  productsController.createProduct,
);

productsRouter.get(
  "/manage/:id",
  sellerOrAdmin,
  validate({ params: idParamsSchema }),
  productsController.getManagedProduct,
);
productsRouter.post(
  "/manage/:id/images",
  sellerOrAdmin,
  validate({ params: idParamsSchema }),
  rawUpload,
  productsController.uploadProductImage,
);
productsRouter.patch(
  "/manage/:id/images/:imageId",
  sellerOrAdmin,
  validate({ params: imageParamsSchema, body: updateProductImageSchema }),
  productsController.updateProductImage,
);
productsRouter.delete(
  "/manage/:id/images/:imageId",
  sellerOrAdmin,
  validate({ params: imageParamsSchema }),
  productsController.deleteProductImage,
);
productsRouter.post(
  "/manage/:id/files",
  sellerOrAdmin,
  validate({ params: idParamsSchema }),
  rawUpload,
  productsController.uploadProductFile,
);
productsRouter.delete(
  "/manage/:id/files/:fileId",
  sellerOrAdmin,
  validate({ params: fileParamsSchema }),
  productsController.deleteProductFile,
);

// Product-scoped reviews.
productsRouter.get(
  "/:slug/reviews",
  validate({
    params: productReviewParamsSchema,
    query: listProductReviewsQuerySchema,
  }),
  reviewsController.listProductReviews,
);
productsRouter.post(
  "/:productId/reviews",
  verifyBuyer,
  validate({ params: productIdParamsSchema, body: createReviewSchema }),
  reviewsController.createProductReview,
);

productsRouter.get(
  "/:slug",
  validate({ params: productSlugParamsSchema }),
  productsController.getProduct,
);

// Product lifecycle (ownership and role are enforced in the service/middleware).
productsRouter.patch(
  "/:id",
  sellerOrAdmin,
  validate({ params: idParamsSchema, body: updateProductSchema }),
  productsController.updateProduct,
);
productsRouter.delete(
  "/:id",
  sellerOrAdmin,
  validate({ params: idParamsSchema }),
  productsController.deleteProduct,
);
productsRouter.post(
  "/:id/submit",
  verifySeller,
  validate({ params: idParamsSchema }),
  productsController.submitProduct,
);
productsRouter.post(
  "/:id/review",
  verifyAdmin,
  validate({ params: idParamsSchema, body: reviewProductSchema }),
  productsController.reviewProduct,
);
productsRouter.patch(
  "/:id/featured",
  verifyAdmin,
  validate({ params: idParamsSchema, body: setFeaturedSchema }),
  productsController.setProductFeatured,
);
productsRouter.post(
  "/:id/archive",
  sellerOrAdmin,
  validate({ params: idParamsSchema }),
  productsController.archiveProduct,
);

export default productsRouter;
