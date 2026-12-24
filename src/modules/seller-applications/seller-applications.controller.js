import { sendData, sendPage } from "../../lib/response.js";
import { toObjectId } from "../../lib/mongo.js";
import * as sellerApplicationsService from "./seller-applications.service.js";

export async function createSellerApplication(req, res) {
  const application = await sellerApplicationsService.createSellerApplication(
    req.user,
    req.validated.body,
  );
  return sendData(res, 201, application);
}

export async function getMySellerApplication(req, res) {
  const application = await sellerApplicationsService.getMySellerApplication(req.user);
  return sendData(res, 200, application);
}

export async function listSellerApplications(req, res) {
  const page = await sellerApplicationsService.listSellerApplications(req.validated.query);
  return sendPage(res, page);
}

export async function getSellerApplication(req, res) {
  const application = await sellerApplicationsService.getSellerApplicationById(
    toObjectId(req.validated.params.id),
    req.user,
  );
  return sendData(res, 200, application);
}

export async function updateSellerApplication(req, res) {
  const application = await sellerApplicationsService.updateSellerApplication(
    toObjectId(req.validated.params.id),
    req.user,
    req.validated.body,
  );
  return sendData(res, 200, application);
}

export async function reviewSellerApplication(req, res) {
  const application = await sellerApplicationsService.reviewSellerApplication(
    toObjectId(req.validated.params.id),
    req.validated.body,
  );
  return sendData(res, 200, application);
}
