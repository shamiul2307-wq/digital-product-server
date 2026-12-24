/**
 * PixelMart takes a 10% platform commission on each paid sale; the seller keeps
 * the remaining 90%. Amounts are integer minor units so the split is computed
 * with half-up rounding and the two parts always add back to the subtotal.
 */
export const PLATFORM_COMMISSION_BPS = 1000;
export const PLATFORM_COMMISSION_PERCENT = PLATFORM_COMMISSION_BPS / 100;
export const SELLER_EARNINGS_BPS = 10_000 - PLATFORM_COMMISSION_BPS;
export const SELLER_EARNINGS_PERCENT = SELLER_EARNINGS_BPS / 100;

function assertMinorAmount(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative integer minor amount.`);
  }
}

/**
 * Splits a sale subtotal into the platform commission and seller earnings.
 * commission = round-half-up(subtotal * bps / 10000); earnings = subtotal - commission.
 */
export function splitSale(subtotalMinor, commissionBps = PLATFORM_COMMISSION_BPS) {
  assertMinorAmount(subtotalMinor, "subtotalMinor");
  assertMinorAmount(commissionBps, "commissionBps");

  if (commissionBps > 10_000) {
    throw new RangeError("commissionBps cannot exceed 10000.");
  }

  const commissionMinor = Math.floor((subtotalMinor * commissionBps + 5_000) / 10_000);
  const sellerEarningsMinor = subtotalMinor - commissionMinor;

  return { commissionMinor, sellerEarningsMinor };
}

export function calculateCommission(subtotalMinor) {
  return splitSale(subtotalMinor);
}

/** Round-half-up percentage of a non-negative integer minor amount. */
export function percentOfMinor(amountMinor, bps) {
  assertMinorAmount(amountMinor, "amountMinor");
  assertMinorAmount(bps, "bps");

  if (bps > 10_000) {
    throw new RangeError("bps cannot exceed 10000.");
  }

  return Math.floor((amountMinor * bps + 5_000) / 10_000);
}

/** Formats an integer minor amount as a two-decimal major-unit string (e.g. 1999 -> "19.99"). */
export function minorToMajorString(amountMinor) {
  assertMinorAmount(amountMinor, "amountMinor");
  const whole = Math.floor(amountMinor / 100);
  const fraction = String(amountMinor % 100).padStart(2, "0");
  return `${whole}.${fraction}`;
}

/**
 * Parses a positive monetary decimal string/number with at most two decimal places
 * into exact integer minor units. Returns null for malformed or unsafe values.
 */
export function majorToMinor(value) {
  let text = value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      return null;
    }
    text = value.toFixed(2);
  }
  if (typeof text !== "string") {
    return null;
  }

  const trimmed = text.trim();
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(trimmed)) {
    return null;
  }

  const [whole, fraction = ""] = trimmed.split(".");
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(minor) ? minor : null;
}
