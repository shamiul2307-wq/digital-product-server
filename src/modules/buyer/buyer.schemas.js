import { z } from "zod";
import { objectIdSchema, paginationFields } from "../../schemas/common.js";

// Buyers may only update their display name. Role, status, and email are
// managed by admins / Better Auth and are rejected here as unknown keys.
export const updateBuyerProfileSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
});

export const listBuyerReviewsQuerySchema = z.strictObject({
  ...paginationFields,
  status: z.enum(["published", "hidden", "removed"]).optional(),
  productId: objectIdSchema.optional(),
});

export const buyerDownloadParamsSchema = z.strictObject({
  orderId: objectIdSchema,
  productId: objectIdSchema,
  fileId: objectIdSchema,
});
