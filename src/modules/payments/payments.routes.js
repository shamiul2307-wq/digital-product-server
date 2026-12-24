import { Router } from "express";
import * as paymentsController from "./payments.controller.js";

const paymentsRouter = Router();

// Public SSLCommerz endpoints. Browser callbacks only redirect after server-side
// validation; IPNs always re-validate with SSLCommerz before settling anything.
paymentsRouter.post("/sslcommerz/callback/success", paymentsController.handleSuccessCallback);
paymentsRouter.post("/sslcommerz/callback/fail", paymentsController.handleFailCallback);
paymentsRouter.post("/sslcommerz/callback/cancel", paymentsController.handleCancelCallback);
paymentsRouter.post("/sslcommerz/ipn", paymentsController.handleIpn);

export default paymentsRouter;
