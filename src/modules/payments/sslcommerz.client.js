import { env } from "../../config/env.js";
import { ApiError } from "../../lib/api-error.js";
import { minorToMajorString } from "../../lib/money.js";

const REQUEST_TIMEOUT_MS = 10_000;
const SANDBOX_BASE_URL = "https://sandbox.sslcommerz.com";
const LIVE_BASE_URL = "https://securepay.sslcommerz.com";

/**
 * Raised when the SSLCommerz API is unreachable, times out, or returns an
 * unusable response. Messages are intentionally generic so credentials, raw
 * gateway payloads, and transport details never reach logs or API clients.
 */
export class PaymentGatewayError extends Error {
  constructor(message = "Payment gateway request failed.") {
    super(message);
    this.name = "PaymentGatewayError";
  }
}

export function isSslcommerzConfigured() {
  return Boolean(env.SSLCOMMERZ_STORE_ID && env.SSLCOMMERZ_STORE_PASSWORD);
}

export function assertSslcommerzConfigured() {
  if (!isSslcommerzConfigured()) {
    throw new ApiError(
      503,
      "PAYMENT_NOT_CONFIGURED",
      "Online payment is not configured for this environment.",
    );
  }
}

function gatewayBaseUrl() {
  if (env.SSLCOMMERZ_BASE_URL) {
    return env.SSLCOMMERZ_BASE_URL;
  }
  return env.SSLCOMMERZ_IS_LIVE ? LIVE_BASE_URL : SANDBOX_BASE_URL;
}

function safeText(value, maxLength = 200) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const text = String(value).trim();
  return text ? text.slice(0, maxLength) : null;
}

function parseGatewayJson(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Creates a hosted SSLCommerz checkout session for a server-priced order.
 * Credentials stay server-side and are never logged or returned.
 */
export async function initiateHostedPayment({
  tranId,
  amountMinor,
  currency,
  order,
  buyer,
  itemCount,
  successUrl,
  failUrl,
  cancelUrl,
  ipnUrl,
}) {
  assertSslcommerzConfigured();

  const params = new URLSearchParams({
    store_id: env.SSLCOMMERZ_STORE_ID,
    store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
    total_amount: minorToMajorString(amountMinor),
    currency,
    tran_id: tranId,
    success_url: successUrl,
    fail_url: failUrl,
    cancel_url: cancelUrl,
    ipn_url: ipnUrl,
    shipping_method: "NO",
    num_of_item: String(itemCount),
    product_name: `PixelMart order ${order.orderNumber}`.slice(0, 100),
    product_category: "Digital Goods",
    product_profile: "general",
    cus_name: (buyer?.name ?? "PixelMart Buyer").slice(0, 100),
    cus_email: (buyer?.email ?? "buyer@pixelmart.invalid").slice(0, 100),
    cus_add1: "N/A",
    cus_city: "N/A",
    cus_state: "N/A",
    cus_postcode: "0000",
    cus_country: "United States",
    cus_phone: "0000000000",
    value_a: String(order._id),
    value_b: tranId,
  });

  let response;
  try {
    response = await fetch(`${gatewayBaseUrl()}/gwprocess/v4/api.php`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new PaymentGatewayError("Could not reach the payment gateway.");
  }

  if (!response.ok) {
    throw new PaymentGatewayError("The payment gateway rejected the session request.");
  }

  let body;
  try {
    body = parseGatewayJson(await response.text());
  } catch {
    throw new PaymentGatewayError("The payment gateway returned an unreadable response.");
  }
  if (!body) {
    throw new PaymentGatewayError("The payment gateway returned an unreadable response.");
  }

  const gatewayUrl = safeText(body.GatewayPageURL, 2048);
  if (body.status !== "SUCCESS" || !gatewayUrl) {
    throw new PaymentGatewayError("The payment gateway declined to create a checkout session.");
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(gatewayUrl);
  } catch {
    throw new PaymentGatewayError("The payment gateway returned an invalid checkout URL.");
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new PaymentGatewayError("The payment gateway returned an invalid checkout URL.");
  }

  return {
    gatewayUrl: parsedUrl.toString(),
    sessionKey: safeText(body.sessionkey, 256),
  };
}

/**
 * Calls SSLCommerz's server-side validation API for a transaction and returns
 * only the normalized fields needed to verify it. Raw response data is never
 * logged or persisted.
 */
export async function validateTransaction({ valId, tranId }) {
  assertSslcommerzConfigured();

  const params = new URLSearchParams({
    val_id: valId,
    store_id: env.SSLCOMMERZ_STORE_ID,
    store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
    format: "json",
    v: "1",
  });

  let response;
  try {
    response = await fetch(
      `${gatewayBaseUrl()}/validator/api/validationserverAPI.php?${params.toString()}`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
  } catch {
    throw new PaymentGatewayError("Could not reach the payment validation service.");
  }

  if (!response.ok) {
    throw new PaymentGatewayError("The payment validation service is unavailable.");
  }

  let body;
  try {
    body = parseGatewayJson(await response.text());
  } catch {
    throw new PaymentGatewayError(
      "The payment validation service returned an unreadable response.",
    );
  }
  if (!body) {
    throw new PaymentGatewayError(
      "The payment validation service returned an unreadable response.",
    );
  }

  return {
    status: safeText(body.status, 64) ?? "",
    tranId: safeText(body.tran_id, 128) ?? "",
    valId: safeText(body.val_id, 128) ?? "",
    amount: body.amount ?? null,
    currency: safeText(body.currency, 16) ?? "",
    bankTranId: safeText(body.bank_tran_id, 128),
    requestTranId: tranId,
  };
}
