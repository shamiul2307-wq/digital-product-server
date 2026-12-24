import { z } from "zod";
import { objectIdSchema, paginationFields } from "../../schemas/common.js";

const ratingSchema = z.number().int().min(1).max(5);
const titleSchema = z.string().trim().max(120);
const bodySchema = z.string().trim().max(2000);
const reviewStatusSchema = z.enum(["published", "hidden", "removed"]);
const moderationReasonSchema = z.string().trim().min(3).max(500);

export const productReviewParamsSchema = z.strictObject({
  slug: z.string().trim().min(1).max(120),
});

export const productIdParamsSchema = z.strictObject({
  productId: objectIdSchema,
});

export const createReviewSchema = z.strictObject({
  rating: ratingSchema,
  title: titleSchema.optional().default(""),
  body: bodySchema.optional().default(""),
});

export const listProductReviewsQuerySchema = z.strictObject({
  ...paginationFields,
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

export const recentReviewsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(12).default(4),
});

export const listReviewsQuerySchema = z.strictObject({
  ...paginationFields,
  productId: objectIdSchema.optional(),
  buyerUserId: objectIdSchema.optional(),
  status: reviewStatusSchema.optional(),
});

export const updateReviewSchema = z
  .strictObject({
    rating: ratingSchema.optional(),
    title: titleSchema.optional(),
    body: bodySchema.optional(),
    status: reviewStatusSchema.optional(),
    moderationReason: moderationReasonSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided.",
  })
  .refine(
    (value) =>
      value.status !== "hidden" && value.status !== "removed"
        ? true
        : Boolean(value.moderationReason),
    {
      message: "moderationReason is required when hiding or removing a review.",
      path: ["moderationReason"],
    },
  )
  .refine(
    (value) => !value.moderationReason || value.status === "hidden" || value.status === "removed",
    {
      message: "moderationReason is only valid when status is hidden or removed.",
      path: ["moderationReason"],
    },
  );
