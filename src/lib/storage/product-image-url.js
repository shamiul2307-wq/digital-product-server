import { isValidImgBbDirectUrl } from "./imgbb-storage.js";

/**
 * Resolves the public URL for a product image document. Migrated and newly
 * uploaded ImgBB images expose their canonical direct image URL; legacy local
 * images fall back to the visibility-checked media route.
 */
export function resolveProductImageUrl(image) {
  if (!image) {
    return null;
  }

  if (isValidImgBbDirectUrl(image.url)) {
    return image.url;
  }

  return image._id ? `/api/v1/media/images/${image._id}` : null;
}
