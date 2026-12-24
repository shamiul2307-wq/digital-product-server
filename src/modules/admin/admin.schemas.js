import { z } from "zod";
import { paginationFields } from "../../schemas/common.js";

export const listAdminPaymentsQuerySchema = z.strictObject({
  ...paginationFields,
  status: z.enum(["pending", "processing", "succeeded", "failed", "expired"]).optional(),
  provider: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .transform((value) => value.toLowerCase())
    .optional(),
  q: z.string().trim().min(1).max(100).optional(),
});
