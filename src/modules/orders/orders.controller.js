import { sendData, sendPage } from "../../lib/response.js";
import { toObjectId } from "../../lib/mongo.js";
import * as ordersService from "./orders.service.js";

export async function createOrder(req, res) {
  const order = await ordersService.createOrder(req.user, req.validated.body);
  return sendData(res, 201, order);
}

export async function listOrders(req, res) {
  const page = await ordersService.listOrders(req.user, req.validated.query);
  return sendPage(res, page);
}

export async function getOrder(req, res) {
  const order = await ordersService.getOrderById(
    req.user,
    toObjectId(req.validated.params.id),
    req.order,
  );
  return sendData(res, 200, order);
}

export async function payOrder(req, res) {
  const session = await ordersService.payOrder(
    req.user,
    toObjectId(req.validated.params.id),
    req.order,
  );
  return sendData(res, 200, session);
}

export async function cancelOrder(req, res) {
  const order = await ordersService.cancelOrder(
    req.user,
    toObjectId(req.validated.params.id),
    req.order,
  );
  return sendData(res, 200, order);
}
