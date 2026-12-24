import { z } from "zod";
import {
  currencySchema,
  moderationDecisionSchema,
  objectIdSchema,
  paginationFields,
  slugSchema,
} from "../../schemas/common.js";

const titleSchema = z.string().trim().min(2).max(140);
const summarySchema = z.string().trim().min(10).max(300);
const descriptionSchema = z.string().trim().min(20).max(10000);
const tagsSchema = z.array(z.string().trim().toLowerCase().min(1).max(30)).max(10);
const priceMinorSchema = z.number().int().min(1).max(1_000_000_000);
const compareAtPriceMinorSchema = priceMinorSchema.nullable();
const featuresSchema = z
  .array(z.string().trim().min(2).max(60))
  .max(6, "A product can list at most 6 highlight features.");
const licenseTypeSchema = z.enum(["personal", "commercial", "extended"]);

const productStatusSchema = z.enum(["draft", "pending_review", "approved", "rejected", "archived"]);
const productSortSchema = z.enum([
  "newest",
  "oldest",
  "title_asc",
  "title_desc",
  "price_asc",
  "price_desc",
  "rating",
  "rating_asc",
  "trending",
  "sales_asc",
]);
const fileTypeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^\.?[a-z0-9]{1,10}$/, "must be a file extension such as pdf or zip")
  .transform((value) => value.replace(/^\./, ""));
const dateQuerySchema = z.coerce.date();

export const createProductSchema = z
  .strictObject({
    categoryId: objectIdSchema,
    title: titleSchema,
    slug: slugSchema.optional(),
    summary: summarySchema,
    description: descriptionSchema,
    tags: tagsSchema.optional().default([]),
    priceMinor: priceMinorSchema,
    compareAtPriceMinor: compareAtPriceMinorSchema.optional(),
    features: featuresSchema.optional().default([]),
    currency: currencySchema.optional(),
    licenseType: licenseTypeSchema,
  })
  .refine(
    (value) =>
      value.compareAtPriceMinor === undefined ||
      value.compareAtPriceMinor === null ||
      value.compareAtPriceMinor > value.priceMinor,
    {
      message: "compareAtPriceMinor must be greater than priceMinor.",
      path: ["compareAtPriceMinor"],
    },
  );

export const updateProductSchema = z
  .strictObject({
    title: titleSchema.optional(),
    slug: slugSchema.optional(),
    summary: summarySchema.optional(),
    description: descriptionSchema.optional(),
    tags: tagsSchema.optional(),
    priceMinor: priceMinorSchema.optional(),
    compareAtPriceMinor: compareAtPriceMinorSchema.optional(),
    features: featuresSchema.optional(),
    categoryId: objectIdSchema.optional(),
    licenseType: licenseTypeSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided.",
  });

export const reviewProductSchema = z
  .strictObject({
    decision: moderationDecisionSchema,
    revision: z.number().int().min(1),
    featured: z.boolean().optional(),
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .refine((value) => value.decision !== "reject" || Boolean(value.reason), {
    message: "reason is required when rejecting a product.",
    path: ["reason"],
  });

export const setFeaturedSchema = z.strictObject({
  featured: z.boolean(),
});

export const listProductsQuerySchema = z
  .strictObject({
    ...paginationFields,
    // General keyword search across title (name), summary, description, and tags.
    q: z.string().trim().min(1).max(100).optional(),
    // Field-specific filters for name and description search.
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().min(1).max(100).optional(),
    // Exact tag filter (case-insensitive).
    tag: z
      .string()
      .trim()
      .min(1)
      .max(30)
      .transform((value) => value.toLowerCase())
      .optional(),
    category: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .transform((value) => value.toLowerCase())
      .optional(),
    seller: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .transform((value) => value.toLowerCase())
      .optional(),
    featured: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      .optional(),
    minRating: z.coerce.number().min(0).max(5).optional(),
    maxRating: z.coerce.number().min(0).max(5).optional(),
    minPriceMinor: z.coerce.number().int().min(0).optional(),
    maxPriceMinor: z.coerce.number().int().min(0).optional(),
    // Filter by delivery file extension (e.g. fileType=pdf).
    fileType: fileTypeSchema.optional(),
    // Creation date range (ISO date strings, inclusive).
    createdFrom: dateQuerySchema.optional(),
    createdTo: dateQuerySchema.optional(),
    minSales: z.coerce.number().int().min(0).optional(),
    maxSales: z.coerce.number().int().min(0).optional(),
    sort: productSortSchema.default("newest"),
  })
  .refine(
    (value) =>
      value.minPriceMinor === undefined ||
      value.maxPriceMinor === undefined ||
      value.minPriceMinor <= value.maxPriceMinor,
    {
      message: "minPriceMinor cannot be greater than maxPriceMinor.",
      path: ["maxPriceMinor"],
    },
  )
  .refine(
    (value) =>
      value.minRating === undefined ||
      value.maxRating === undefined ||
      value.minRating <= value.maxRating,
    {
      message: "minRating cannot be greater than maxRating.",
      path: ["maxRating"],
    },
  )
  .refine(
    (value) =>
      value.minSales === undefined ||
      value.maxSales === undefined ||
      value.minSales <= value.maxSales,
    {
      message: "minSales cannot be greater than maxSales.",
      path: ["maxSales"],
    },
  )
  .refine(
    (value) =>
      value.createdFrom === undefined ||
      value.createdTo === undefined ||
      value.createdFrom <= value.createdTo,
    {
      message: "createdFrom cannot be later than createdTo.",
      path: ["createdTo"],
    },
  );

export const listManagedProductsQuerySchema = z.strictObject({
  ...paginationFields,
  status: productStatusSchema.optional(),
  sellerId: objectIdSchema.optional(),
  categoryId: objectIdSchema.optional(),
  q: z.string().trim().min(1).max(100).optional(),
});

export const productSlugParamsSchema = z.strictObject({
  slug: z.string().trim().min(1).max(120),
});

export const updateProductImageSchema = z
  .strictObject({
    alt: z.string().trim().max(160).optional(),
    cover: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field must be provided.",
  });

export const imageParamsSchema = z.strictObject({
  id: objectIdSchema,
  imageId: objectIdSchema,
});

export const fileParamsSchema = z.strictObject({
  id: objectIdSchema,
  fileId: objectIdSchema,
});

// Query parameter `alt` is not accepted on upload; it is set through PATCH.
