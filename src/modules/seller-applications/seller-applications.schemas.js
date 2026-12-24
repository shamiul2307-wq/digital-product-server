import { z } from "zod";
import { objectIdSchema, paginationFields } from "../../schemas/common.js";

const storeNameSchema = z.string().trim().min(2).max(80);
const descriptionSchema = z.string().trim().max(1000);
const statusSchema = z.enum(["pending", "approved", "rejected"]);

export const createSellerApplicationSchema = z.strictObject({
  storeName: storeNameSchema,
  description: descriptionSchema.optional().default(""),
});

export const updateSellerApplicationSchema = z
  .strictObject({
    storeName: storeNameSchema.optional(),
    description: descriptionSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided.",
  });

export const listSellerApplicationsQuerySchema = z.strictObject({
  ...paginationFields,
  status: statusSchema.optional(),
  userId: objectIdSchema.optional(),
});

export const reviewSellerApplicationSchema = z
  .strictObject({
    decision: z.enum(["approve", "reject"]),
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .refine((value) => value.decision !== "reject" || Boolean(value.reason), {
    message: "reason is required when rejecting an application.",
    path: ["reason"],
  });
