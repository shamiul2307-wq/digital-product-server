import { z } from "zod";
import { objectIdSchema, paginationFields } from "../../schemas/common.js";
import { cartItemsSchema, discountCodeSchema } from "../checkout/checkout.schemas.js";

const orderStatusSchema = z.enum(["pending_payment", "paid", "cancelled", "refunded"]);

export const createOrderSchema = z.strictObject({
  items: cartItemsSchema,
  discountCode: discountCodeSchema,
});

export const listOrdersQuerySchema = z.strictObject({
  ...paginationFields,
  status: orderStatusSchema.optional(),
  buyerUserId: objectIdSchema.optional(),
});
