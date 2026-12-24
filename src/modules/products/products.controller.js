import { sendData, sendPage } from "../../lib/response.js";
import { ApiError } from "../../lib/api-error.js";
import { toObjectId } from "../../lib/mongo.js";
import * as productsService from "./products.service.js";

function requireRawBuffer(req) {
  if (Buffer.isBuffer(req.body)) {
    return req.body;
  }

  // body-parser represents a missing/empty entity as an empty object.
  if (
    req.body &&
    typeof req.body === "object" &&
    !Array.isArray(req.body) &&
    Object.keys(req.body).length === 0
  ) {
    return Buffer.alloc(0);
  }

  throw new ApiError(
    415,
    "UNSUPPORTED_MEDIA_TYPE",
    "Send the file as raw bytes in the request body with the X-File-Name header.",
  );
}

export async function listProducts(req, res) {
  const page = await productsService.listPublicProducts(req.validated.query);
  return sendPage(res, page);
}

export async function listManagedProducts(req, res) {
  const page = await productsService.listManagedProducts(req.user, req.validated.query);
  return sendPage(res, page);
}

export async function getManagedProduct(req, res) {
  const product = await productsService.getManagedProduct(
    req.user,
    toObjectId(req.validated.params.id),
  );
  return sendData(res, 200, product);
}

export async function getProduct(req, res) {
  const product = await productsService.getPublicProductBySlug(req.validated.params.slug);
  return sendData(res, 200, product);
}

export async function createProduct(req, res) {
  const product = await productsService.createProduct(req.user, req.validated.body);
  return sendData(res, 201, product);
}

export async function updateProduct(req, res) {
  const product = await productsService.updateProduct(
    req.user,
    toObjectId(req.validated.params.id),
    req.validated.body,
  );
  return sendData(res, 200, product);
}

export async function submitProduct(req, res) {
  const product = await productsService.submitProduct(
    req.user,
    toObjectId(req.validated.params.id),
  );
  return sendData(res, 200, product);
}

export async function reviewProduct(req, res) {
  const product = await productsService.reviewProduct(
    toObjectId(req.validated.params.id),
    req.validated.body,
  );
  return sendData(res, 200, product);
}

export async function setProductFeatured(req, res) {
  const product = await productsService.setProductFeatured(
    toObjectId(req.validated.params.id),
    req.validated.body.featured,
  );
  return sendData(res, 200, product);
}

export async function archiveProduct(req, res) {
  const product = await productsService.archiveProduct(
    req.user,
    toObjectId(req.validated.params.id),
  );
  return sendData(res, 200, product);
}

export async function deleteProduct(req, res) {
  const result = await productsService.deleteProduct(req.user, toObjectId(req.validated.params.id));
  return sendData(res, 200, result);
}

export async function uploadProductImage(req, res) {
  const product = await productsService.uploadProductImage(
    req.user,
    toObjectId(req.validated.params.id),
    requireRawBuffer(req),
    req.get("x-file-name"),
  );
  return sendData(res, 201, product);
}

export async function updateProductImage(req, res) {
  const product = await productsService.updateProductImage(
    req.user,
    toObjectId(req.validated.params.id),
    toObjectId(req.validated.params.imageId, "imageId"),
    req.validated.body,
  );
  return sendData(res, 200, product);
}

export async function deleteProductImage(req, res) {
  const product = await productsService.deleteProductImage(
    req.user,
    toObjectId(req.validated.params.id),
    toObjectId(req.validated.params.imageId, "imageId"),
  );
  return sendData(res, 200, product);
}

export async function uploadProductFile(req, res) {
  const product = await productsService.uploadProductFile(
    req.user,
    toObjectId(req.validated.params.id),
    requireRawBuffer(req),
    req.get("x-file-name"),
  );
  return sendData(res, 201, product);
}

export async function deleteProductFile(req, res) {
  const product = await productsService.deleteProductFile(
    req.user,
    toObjectId(req.validated.params.id),
    toObjectId(req.validated.params.fileId, "fileId"),
  );
  return sendData(res, 200, product);
}
