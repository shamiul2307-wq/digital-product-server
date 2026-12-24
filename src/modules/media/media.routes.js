import { Router } from "express";
import { getCollection } from "../../config/database.js";
import { COLLECTIONS } from "../../db/collections.js";
import { ApiError } from "../../lib/api-error.js";
import { readStoredBuffer } from "../../lib/file-storage.js";
import { toObjectId } from "../../lib/mongo.js";
import { resolveOptionalRequestUser } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { idParamsSchema } from "../../schemas/common.js";

const imagesCollection = () => getCollection(COLLECTIONS.productImages);
const productsCollection = () => getCollection(COLLECTIONS.products);

const mediaRouter = Router();

function notFound() {
  return new ApiError(404, "IMAGE_NOT_FOUND", "Image not found.");
}

/**
 * Serves product preview images.
 * - Approved products are public (cacheable).
 * - Any other status is visible only to the owning seller or an admin.
 * Storage keys are never accepted from clients; only the image id is routed.
 */
mediaRouter.get("/images/:id", validate({ params: idParamsSchema }), async (req, res, next) => {
  try {
    const imageId = toObjectId(req.validated.params.id);
   const image = await imagesCollection().findOne({ _id: imageId });

if (!image) {
  console.error("DEBUG: IMAGE DOCUMENT NOT FOUND");
  throw notFound();
}

console.log("DEBUG: IMAGE DOCUMENT FOUND", image.storageKey);

    const product = await productsCollection().findOne(
      { _id: image.productId },
      { projection: { sellerId: 1, status: 1 } },
    );
    if (!product) {
  console.error("DEBUG: PRODUCT DOCUMENT NOT FOUND");
  throw notFound();
}

console.log("DEBUG: PRODUCT DOCUMENT FOUND");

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

    let bytes;

try {
  bytes = await readStoredBuffer(image.storageKey);
} catch (error) {
  console.error("IMAGE STORAGE ERROR:", error.message);
  throw notFound();
} 
    

    res.setHeader("Content-Type", image.mimeType);
    res.setHeader("Content-Length", String(bytes.length));
    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).end(bytes);
  } catch (error) {
    next(error);
  }
});

export default mediaRouter;
