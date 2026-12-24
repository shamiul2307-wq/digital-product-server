import { z } from "zod";
import { objectIdSchema } from "../../schemas/common.js";

export const cartItemsSchema = z
  .array(
    z.strictObject({
      productId: objectIdSchema,
      quantity: z.number().int().min(1).max(10).default(1),
    }),
  )
  .min(1)
  .max(20)
  .refine(
    (items) => new Set(items.map((item) => item.productId.toLowerCase())).size === items.length,
    { message: "Duplicate products are not allowed in one order.", path: ["items"] },
  );

export const discountCodeSchema = z
  .union([z.literal(""), z.string().trim().min(1).max(40)])
  .nullish()
  .transform((value) => (value ? value.toUpperCase() : undefined));

export const quoteCheckoutSchema = z.strictObject({
  items: cartItemsSchema,
  discountCode: discountCodeSchema,
});
