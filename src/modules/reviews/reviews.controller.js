import { sendData, sendPage } from "../../lib/response.js";
import { toObjectId } from "../../lib/mongo.js";
import * as reviewsService from "./reviews.service.js";

export async function listProductReviews(req, res) {
  const page = await reviewsService.listPublishedProductReviews(
    req.validated.params.slug,
    req.validated.query,
  );
  return sendPage(res, page);
}

export async function listRecentReviews(req, res) {
  const reviews = await reviewsService.listRecentPublishedReviews(req.validated.query);
  return sendData(res, 200, reviews);
}

export async function createProductReview(req, res) {
  const review = await reviewsService.createProductReview(
    req.user,
    toObjectId(req.validated.params.productId, "productId"),
    req.validated.body,
  );
  return sendData(res, 201, review);
}

export async function listReviews(req, res) {
  const page = await reviewsService.listReviews(req.validated.query);
  return sendPage(res, page);
}

export async function updateReview(req, res) {
  const review = await reviewsService.updateReview(
    req.user,
    toObjectId(req.validated.params.id),
    req.validated.body,
  );
  return sendData(res, 200, review);
}

export async function deleteReview(req, res) {
  const result = await reviewsService.deleteReview(req.user, toObjectId(req.validated.params.id));
  return sendData(res, 200, result);
}
