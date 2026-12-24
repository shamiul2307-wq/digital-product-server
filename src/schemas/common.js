import { z } from "zod";
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from "../lib/pagination.js";

export const objectIdSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{24}$/, "must be a valid 24-character identifier");

export const idParamsSchema = z.strictObject({ id: objectIdSchema });

export const slugSchema = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/, "must contain letters, numbers, and single hyphens")
  .transform((value) => value.toLowerCase());

export const currencySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, "must be a 3-letter ISO 4217 currency code")
  .transform((value) => value.toUpperCase());

export const paginationFields = {
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: z.string().trim().min(1).max(1024).optional(),
  // Optional numbered pagination (returns totalItems/currentPage/totalPages/pageSize).
  page: z.coerce.number().int().min(1).max(100_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
};

export const paginationQuerySchema = z.strictObject(paginationFields);

export const moderationDecisionSchema = z.enum(["approve", "reject"]);
