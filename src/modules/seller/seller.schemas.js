import { z } from "zod";
import { objectIdSchema, paginationFields } from "../../schemas/common.js";

const storeNameSchema = z.string().trim().min(2).max(80);
const descriptionSchema = z.string().trim().max(1000);

export const updateSellerProfileSchema = z
  .strictObject({
    storeName: storeNameSchema.optional(),
    description: descriptionSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided.",
  });

export const listSellerSalesQuerySchema = z.strictObject({
  ...paginationFields,
});

export const listSellerReviewsQuerySchema = z.strictObject({
  ...paginationFields,
  productId: objectIdSchema.optional(),
  status: z.enum(["published", "hidden", "removed"]).optional(),
});
