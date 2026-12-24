import { sendData } from "../../lib/response.js";
import { toObjectId } from "../../lib/mongo.js";
import * as categoriesService from "./categories.service.js";

export async function listCategories(_req, res) {
  const categories = await categoriesService.listActiveCategories();
  return sendData(res, 200, categories);
}

export async function getCategory(req, res) {
  const category = await categoriesService.getActiveCategoryById(
    toObjectId(req.validated.params.id),
  );
  return sendData(res, 200, category);
}

export async function createCategory(req, res) {
  const category = await categoriesService.createCategory(req.validated.body);
  return sendData(res, 201, category);
}

export async function updateCategory(req, res) {
  const category = await categoriesService.updateCategory(
    toObjectId(req.validated.params.id),
    req.validated.body,
  );
  return sendData(res, 200, category);
}

export async function deleteCategory(req, res) {
  const category = await categoriesService.deactivateCategory(toObjectId(req.validated.params.id));
  return sendData(res, 200, category);
}
