import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError } from "../../lib/api-error.js";
import { logger } from "../../lib/logger.js";
import { toObjectId } from "../../lib/mongo.js";
import * as productsService from "../products/products.service.js";
import { AiProviderError, generateRecommendationCandidates } from "./ai-provider.js";

const MAX_CONTEXT_PRODUCTS = 150;
const productsCollection = () => getCollection(COLLECTIONS.products);
const categoriesCollection = () => getCollection(COLLECTIONS.categories);

async function loadApprovedCatalogContext() {
  const docs = await productsCollection()
    .find(
      { status: "approved" },
      {
        projection: {
          title: 1,
          slug: 1,
          summary: 1,
          tags: 1,
          priceMinor: 1,
          currency: 1,
          licenseType: 1,
          ratingAvg: 1,
          ratingCount: 1,
          totalSales: 1,
          categoryId: 1,
        },
      },
    )
    .sort({ featured: -1, totalSales: -1, ratingAvg: -1, _id: -1 })
    .limit(MAX_CONTEXT_PRODUCTS)
    .toArray();

  if (docs.length === 0) {
    return [];
  }

  const categoryIds = [...new Set(docs.map((doc) => String(doc.categoryId)))].map((id) =>
    toObjectId(id),
  );
  const categories = await categoriesCollection()
    .find({ _id: { $in: categoryIds } }, { projection: { name: 1 } })
    .toArray();
  const categoryMap = new Map(categories.map((category) => [String(category._id), category.name]));

  return docs.map((doc) => ({
    id: String(doc._id),
    slug: doc.slug,
    title: doc.title,
    summary: doc.summary,
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    priceMinor: doc.priceMinor,
    currency: doc.currency,
    licenseType: doc.licenseType,
    ratingAvg: doc.ratingAvg,
    ratingCount: doc.ratingCount,
    totalSales: doc.totalSales,
    category: categoryMap.get(String(doc.categoryId)) ?? null,
  }));
}

function cleanReason(value) {
  const withoutControlCharacters = Array.from(String(value), (character) => {
    const code = character.codePointAt(0);
    return code < 32 || code === 127 ? " " : character;
  }).join("");

  return withoutControlCharacters.replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * Natural-language product discovery. Only approved products are supplied to
 * the provider, and every returned ID is re-validated against that same
 * approved context (and re-fetched through the public product service) before
 * it is returned to the browser.
 */
export async function recommendProducts({ query, limit }) {
  const context = await loadApprovedCatalogContext();
  if (context.length === 0) {
    return {
      query,
      provider: "none",
      recommendations: [],
      products: [],
    };
  }

  let result;
  try {
    result = await generateRecommendationCandidates({ query, products: context, limit });
  } catch (error) {
    if (error instanceof AiProviderError) {
      logger.warn(
        {
          event: "ai.recommendation_failed",
          provider: "openai",
          code: error.code,
          queryLength: query.length,
        },
        "AI product recommendation request failed.",
      );
      if (error.code === "AI_TIMEOUT") {
        throw new ApiError(
          504,
          "AI_TIMEOUT",
          "Product recommendations took too long. Please try again.",
        );
      }
      throw new ApiError(
        502,
        "AI_UNAVAILABLE",
        "Product recommendations are temporarily unavailable.",
      );
    }
    throw error;
  }

  const approvedById = new Map(context.map((product) => [product.id, product]));
  const seen = new Set();
  const candidates = [];

  for (const pick of result.picks) {
    const productId = String(pick?.productId ?? "").trim();
    if (!/^[0-9a-f]{24}$/i.test(productId) || !approvedById.has(productId) || seen.has(productId)) {
      continue;
    }
    const reason = cleanReason(pick?.reason ?? "");
    if (!reason) {
      continue;
    }
    seen.add(productId);
    candidates.push({ productId, reason });
    if (candidates.length >= limit) {
      break;
    }
  }

  const resolved = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        const product = await productsService.getPublicProductById(
          toObjectId(candidate.productId, "productId"),
        );
        return {
          recommendation: {
            productId: product.id,
            slug: product.slug,
            reason: candidate.reason,
          },
          product,
        };
      } catch {
        // Product was archived/unapproved between context load and validation.
        return null;
      }
    }),
  );

  const valid = resolved.filter(Boolean);

  return {
    query,
    provider: result.provider,
    recommendations: valid.map((entry) => entry.recommendation),
    products: valid.map((entry) => entry.product),
  };
}
