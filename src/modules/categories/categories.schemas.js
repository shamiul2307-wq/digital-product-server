import { z } from "zod";
import { objectIdSchema, slugSchema } from "../../schemas/common.js";

const nameSchema = z.string().trim().min(2).max(80);
const descriptionSchema = z.string().trim().max(500);
const parentIdSchema = objectIdSchema.nullable();
const sortOrderSchema = z.number().int().min(-1000).max(1000);

export const createCategorySchema = z.strictObject({
  name: nameSchema,
  slug: slugSchema.optional(),
  description: descriptionSchema.optional().default(""),
  parentId: parentIdSchema.optional().default(null),
  isActive: z.boolean().optional().default(true),
  sortOrder: sortOrderSchema.optional().default(0),
});

export const updateCategorySchema = z
  .strictObject({
    name: nameSchema.optional(),
    slug: slugSchema.optional(),
    description: descriptionSchema.optional(),
    parentId: parentIdSchema.optional(),
    isActive: z.boolean().optional(),
    sortOrder: sortOrderSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided.",
  });
