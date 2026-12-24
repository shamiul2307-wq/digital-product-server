import { Router } from "express";
import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError } from "../../lib/api-error.js";
import { readProductImageBuffer } from "../../lib/file-storage.js";
import { toObjectId } from "../../lib/mongo.js";
import { isValidImgBbDirectUrl } from "../../lib/storage/imgbb-storage.js";
import { resolveOptionalRequestUser } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { idParamsSchema } from "../../schemas/common.js";

const imagesCollection = () => getCollection(COLLECTIONS.productImages);
const productsCollection = () => getCollection(COLLECTIONS.products);

const mediaRouter = Router();

// Product preview images are embedded by the separate web origin. Helmet's
// default `same-origin` CORP would block those <img> requests; visibility is
// enforced below before any bytes or ImgBB redirect are returned.
mediaRouter.use((_req, res, next) => {
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
});

function notFound() {
  return new ApiError(404, "IMAGE_NOT_FOUND", "Image not found.");
}

/**
 * Serves product preview images.
 * - Approved products are public (cacheable).
 * - Any other status is visible only to the owning seller or an admin.
 * - ImgBB-backed images redirect to their canonical direct image URL after the
 *   visibility check; legacy local images stream from private storage.
 * Storage keys are never accepted from clients; only the image id is routed.
 */
mediaRouter.get("/images/:id", validate({ params: idParamsSchema }), async (req, res, next) => {
  try {
    const image = await imagesCollection().findOne({
      _id: toObjectId(req.validated.params.id, "id"),
    });
    if (!image) {
      throw notFound();
    }

    const product = await productsCollection().findOne(
      { _id: image.productId },
      { projection: { sellerId: 1, status: 1 } },
    );
    if (!product) {
      throw notFound();
    }

    let cacheControl = "public, max-age=60";

    if (product.status !== "approved") {
      const actor = await resolveOptionalRequestUser(req);
      if (!actor) {
        throw notFound();
      }

      const isOwner = actor.role === "seller" && product.sellerId.equals(toObjectId(actor.id));
      if (actor.role !== "admin" && !isOwner) {
        throw new ApiError(403, "FORBIDDEN", "You do not have permission to view this image.");
      }

      cacheControl = "private, no-store";
    }

    res.setHeader("Cache-Control", cacheControl);

    if (isValidImgBbDirectUrl(image.url)) {
      res.setHeader("Referrer-Policy", "no-referrer");
      res.redirect(302, image.url);
      return;
    }

    let bytes;
    try {
      bytes = await readProductImageBuffer(image.storageKey);
    } catch {
      throw notFound();
    }

    res.setHeader("Content-Type", image.mimeType);
    res.setHeader("Content-Length", String(bytes.length));
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).end(bytes);
  } catch (error) {
    next(error);
  }
});

export default mediaRouter;
