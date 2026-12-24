import { sendData } from "../../lib/response.js";
import * as adminService from "./admin.service.js";
import * as paymentsService from "../payments/payments.service.js";

export async function getDashboard(req, res) {
  const dashboard = await adminService.getAdminDashboard(req.user);
  return sendData(res, 200, dashboard);
}

export async function listPayments(req, res) {
  const page = await paymentsService.listAdminPayments(req.validated.query);
  return res.status(200).json(page);
}
