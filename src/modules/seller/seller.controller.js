import { sendData, sendPage } from "../../lib/response.js";
import * as sellerService from "./seller.service.js";

export async function getProfile(req, res) {
  const profile = await sellerService.getSellerProfile(req.user);
  return sendData(res, 200, profile);
}

export async function updateProfile(req, res) {
  const profile = await sellerService.updateSellerProfile(req.user, req.validated.body);
  return sendData(res, 200, profile);
}

export async function getDashboard(req, res) {
  const dashboard = await sellerService.getSellerDashboard(req.user);
  return sendData(res, 200, dashboard);
}

export async function listSales(req, res) {
  const page = await sellerService.listSellerSales(req.user, req.validated.query);
  return sendPage(res, page);
}

export async function getReports(req, res) {
  const reports = await sellerService.getSellerReports(req.user);
  return sendData(res, 200, reports);
}

export async function listReviews(req, res) {
  const page = await sellerService.listSellerReviews(req.user, req.validated.query);
  return sendPage(res, page);
}
