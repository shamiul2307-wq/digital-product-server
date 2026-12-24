import { Router } from "express";
import { verifyAdmin } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import * as adminController from "./admin.controller.js";
import { listAdminPaymentsQuerySchema } from "./admin.schemas.js";

const adminRouter = Router();

// Every admin API route enforces the admin role server-side.
adminRouter.use(verifyAdmin);

adminRouter.get("/dashboard", adminController.getDashboard);
adminRouter.get(
  "/payments",
  validate({ query: listAdminPaymentsQuerySchema }),
  adminController.listPayments,
);

export default adminRouter;
