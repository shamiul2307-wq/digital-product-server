import { z } from "zod";
import { paginationFields } from "../../schemas/common.js";

const roleSchema = z.enum(["buyer", "seller", "admin"]);
const statusSchema = z.enum(["active", "suspended"]);
const nameSchema = z.string().trim().min(1).max(80);
const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "must be a valid email address");

export const createUserSchema = z.strictObject({
  email: emailSchema,
  name: nameSchema,
  role: roleSchema.default("buyer"),
});

export const updateUserSchema = z
  .strictObject({
    name: nameSchema.optional(),
    role: roleSchema.optional(),
    status: statusSchema.optional(),
    suspensionReason: z.string().trim().min(3).max(500).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided.",
  })
  .refine((value) => value.status !== "suspended" || Boolean(value.suspensionReason), {
    message: "suspensionReason is required when suspending a user.",
    path: ["suspensionReason"],
  })
  .refine((value) => !value.suspensionReason || value.status === "suspended", {
    message: "suspensionReason is only valid when status is suspended.",
    path: ["suspensionReason"],
  });

export const listUsersQuerySchema = z.strictObject({
  ...paginationFields,
  q: z.string().trim().min(1).max(100).optional(),
  role: roleSchema.optional(),
  status: statusSchema.optional(),
});
