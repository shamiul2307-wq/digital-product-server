import { Router } from "express";
import { z } from "zod";
import { validate } from "../../middleware/validate.js";
import { sendData } from "../../lib/response.js";
import * as sellersService from "./sellers.service.js";

const listSellersQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(12).default(6),
});

const sellerSlugParamsSchema = z.strictObject({
  slug: z.string().trim().min(1).max(80),
});

export async function listPublicSellers(req, res) {
  const sellers = await sellersService.listPublicSellers(req.validated.query);
  return sendData(res, 200, sellers);
}

export async function getPublicSeller(req, res) {
  const seller = await sellersService.getPublicSellerBySlug(req.validated.params.slug);
  return sendData(res, 200, seller);
}

const sellersRouter = Router();

sellersRouter.get("/", validate({ query: listSellersQuerySchema }), listPublicSellers);
sellersRouter.get("/:slug", validate({ params: sellerSlugParamsSchema }), getPublicSeller);

export default sellersRouter;
