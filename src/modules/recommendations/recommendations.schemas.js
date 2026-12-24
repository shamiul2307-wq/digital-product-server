import { z } from "zod";

export const recommendationRequestSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(3, "Describe what you are looking for in at least 3 characters.")
    .max(300, "Keep the description under 300 characters."),
  limit: z.number().int().min(1).max(8).default(6),
});
