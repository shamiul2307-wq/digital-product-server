import { sendData } from "../../lib/response.js";
import * as recommendationsService from "./recommendations.service.js";

export async function recommendProducts(req, res) {
  const result = await recommendationsService.recommendProducts(req.validated.body);
  return sendData(res, 200, result);
}
