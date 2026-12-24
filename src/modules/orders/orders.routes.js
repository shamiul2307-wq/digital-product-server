import { Router } from "express";
import { idParamsSchema } from "../../schemas/common.js";
import { toObjectId } from "../../lib/mongo.js";
import { requireOwnership, verifyBuyer, verifyToken } from "../../middleware/auth.js";
import { checkoutRateLimiter } from "../../middleware/rate-limits.js";
import { validate } from "../../middleware/validate.js";
import * as ordersController from "./orders.controller.js";
import * as ordersService from "./orders.service.js";
import { createOrderSchema, listOrdersQuerySchema } from "./orders.schemas.js";

const ordersRouter = Router();

const orderOwnership = {
  loadResource: (req) => ordersService.findOrderDocument(toObjectId(req.validated.params.id)),
  ownerField: "buyerUserId",
  notFoundCode: "ORDER_NOT_FOUND",
  notFoundMessage: "Order not found.",
  forbiddenCode: "FORBIDDEN",
  forbiddenMessage: "You do not have permission to access this order.",
  attachAs: "order",
};

// Admins may read any order; buyers only their own.
const orderReadOwnership = requireOwnership({ ...orderOwnership, allowRoles: ["admin"] });
// Paying or cancelling is strictly buyer-only and owner-only (no admin bypass).
const orderBuyerOwnership = requireOwnership({ ...orderOwnership, allowRoles: [] });

ordersRouter.post(
  "/",
  verifyBuyer,
  checkoutRateLimiter,
  validate({ body: createOrderSchema }),
  ordersController.createOrder,
);
ordersRouter.get(
  "/",
  verifyToken,
  validate({ query: listOrdersQuerySchema }),
  ordersController.listOrders,
);
ordersRouter.get(
  "/:id",
  verifyToken,
  validate({ params: idParamsSchema }),
  orderReadOwnership,
  ordersController.getOrder,
);
ordersRouter.post(
  "/:id/pay",
  verifyBuyer,
  validate({ params: idParamsSchema }),
  orderBuyerOwnership,
  ordersController.payOrder,
);
ordersRouter.post(
  "/:id/cancel",
  verifyBuyer,
  validate({ params: idParamsSchema }),
  orderBuyerOwnership,
  ordersController.cancelOrder,
);

export default ordersRouter;
