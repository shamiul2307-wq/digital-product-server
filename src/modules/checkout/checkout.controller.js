import { sendData } from "../../lib/response.js";
import * as checkoutService from "./checkout.service.js";

export async function quote(req, res) {
  const quote = await checkoutService.quoteCheckout(req.user, req.validated.body);
  return sendData(res, 200, quote);
}
