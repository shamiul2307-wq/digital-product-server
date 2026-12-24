import { env } from "../../config/env.js";
import * as paymentsService from "./payments.service.js";

function clientResultUrl(page, { orderId = null, reason = null } = {}) {
  const params = new URLSearchParams();
  if (orderId) {
    params.set("orderId", orderId);
  }
  if (reason) {
    params.set("reason", reason);
  }
  const query = params.toString();
  return `${env.CLIENT_URL}/checkout/${page}${query ? `?${query}` : ""}`;
}

export async function handleSuccessCallback(req, res) {
  const result = await paymentsService.processSuccessCallback(req.body);
  if (result.orderPaid) {
    return res.redirect(303, clientResultUrl("success", { orderId: result.orderId }));
  }
  if (result.outcome === "unavailable") {
    return res.redirect(
      303,
      clientResultUrl("failed", {
        orderId: result.orderId,
        reason: "verification_unavailable",
      }),
    );
  }
  return res.redirect(
    303,
    clientResultUrl("failed", {
      orderId: result.orderId,
      reason: result.failureCode ?? "verification_failed",
    }),
  );
}

export async function handleFailCallback(req, res) {
  const result = await paymentsService.processFailCallback(req.body);
  if (result.orderPaid) {
    return res.redirect(303, clientResultUrl("success", { orderId: result.orderId }));
  }
  return res.redirect(
    303,
    clientResultUrl("failed", {
      orderId: result.orderId,
      reason: "gateway_failed",
    }),
  );
}

export async function handleCancelCallback(req, res) {
  const result = await paymentsService.processCancelCallback(req.body);
  if (result.orderPaid) {
    return res.redirect(303, clientResultUrl("success", { orderId: result.orderId }));
  }
  return res.redirect(
    303,
    clientResultUrl("cancelled", {
      orderId: result.orderId,
      reason: "gateway_cancelled",
    }),
  );
}

export async function handleIpn(req, res) {
  await paymentsService.processIpnCallback(req.body);
  return res.status(200).json({ received: true });
}
