import { sendData } from "../../lib/response.js";
import * as buyerService from "./buyer.service.js";

export async function getDashboard(req, res) {
  const dashboard = await buyerService.getBuyerDashboard(req.user);
  return sendData(res, 200, dashboard);
}

export async function getProfile(req, res) {
  const profile = await buyerService.getBuyerProfile(req.user);
  return sendData(res, 200, profile);
}

export async function updateProfile(req, res) {
  const profile = await buyerService.updateBuyerProfile(req.user, req.validated.body);
  return sendData(res, 200, profile);
}

export async function listReviews(req, res) {
  const page = await buyerService.listBuyerReviews(req.user, req.validated.query);
  return res.status(200).json(page);
}

function contentDisposition(name) {
  const fallback =
    name
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_")
      .slice(0, 180) || "download";
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export async function downloadFile(req, res) {
  const { bytes, file } = await buyerService.prepareBuyerDownload(req.user, req.validated.params);

  res.setHeader("Content-Type", file.mimeType);
  res.setHeader("Content-Length", String(bytes.length));
  res.setHeader("Content-Disposition", contentDisposition(file.name));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.status(200).end(bytes);
}
