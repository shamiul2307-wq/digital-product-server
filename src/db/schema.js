import { COLLECTIONS } from "./collections.js";

const dateOrNull = ["date", "null"];
const stringOrNull = ["string", "null"];
const objectIdOrNull = ["objectId", "null"];
const numberTypes = ["int", "long", "double"];

// Better Auth owns the identity fields (email, emailVerified, image, timestamps);
// PixelMart adds role/status fields on the same document.
const userValidator = {
  bsonType: "object",
  required: ["email", "name", "role", "status", "createdAt", "updatedAt"],
  properties: {
    _id: { bsonType: "objectId" },
    email: { bsonType: "string" },
    emailVerified: { bsonType: "bool" },
    name: { bsonType: "string" },
    image: { bsonType: stringOrNull },
    role: { enum: ["admin", "seller", "buyer"] },
    status: { enum: ["active", "suspended"] },
    suspendedAt: { bsonType: dateOrNull },
    suspensionReason: { bsonType: stringOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const sessionValidator = {
  bsonType: "object",
  required: ["userId", "token", "expiresAt", "createdAt", "updatedAt"],
  properties: {
    _id: { bsonType: "objectId" },
    userId: { bsonType: "objectId" },
    token: { bsonType: "string" },
    expiresAt: { bsonType: "date" },
    ipAddress: { bsonType: stringOrNull },
    userAgent: { bsonType: stringOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const accountValidator = {
  bsonType: "object",
  required: ["userId", "accountId", "providerId", "createdAt", "updatedAt"],
  properties: {
    _id: { bsonType: "objectId" },
    userId: { bsonType: "objectId" },
    accountId: { bsonType: "string" },
    providerId: { bsonType: "string" },
    accessToken: { bsonType: stringOrNull },
    refreshToken: { bsonType: stringOrNull },
    idToken: { bsonType: stringOrNull },
    accessTokenExpiresAt: { bsonType: dateOrNull },
    refreshTokenExpiresAt: { bsonType: dateOrNull },
    scope: { bsonType: stringOrNull },
    password: { bsonType: stringOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const verificationValidator = {
  bsonType: "object",
  required: ["identifier", "value", "expiresAt", "createdAt", "updatedAt"],
  properties: {
    _id: { bsonType: "objectId" },
    identifier: { bsonType: "string" },
    value: { bsonType: "string" },
    expiresAt: { bsonType: "date" },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const sellerApplicationValidator = {
  bsonType: "object",
  required: [
    "userId",
    "storeName",
    "slug",
    "description",
    "status",
    "rejectionReason",
    "submittedAt",
    "reviewedAt",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    userId: { bsonType: "objectId" },
    storeName: { bsonType: "string" },
    slug: { bsonType: "string" },
    description: { bsonType: "string" },
    status: { enum: ["pending", "approved", "rejected"] },
    rejectionReason: { bsonType: stringOrNull },
    submittedAt: { bsonType: dateOrNull },
    reviewedAt: { bsonType: dateOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const categoryValidator = {
  bsonType: "object",
  required: [
    "name",
    "slug",
    "description",
    "parentId",
    "isActive",
    "sortOrder",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    name: { bsonType: "string" },
    slug: { bsonType: "string" },
    description: { bsonType: "string" },
    parentId: { bsonType: objectIdOrNull },
    isActive: { bsonType: "bool" },
    sortOrder: { bsonType: numberTypes },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const productValidator = {
  bsonType: "object",
  required: [
    "sellerId",
    "categoryId",
    "title",
    "slug",
    "summary",
    "description",
    "tags",
    "priceMinor",
    "currency",
    "licenseType",
    "status",
    "revision",
    "featured",
    "ratingAvg",
    "ratingCount",
    "totalSales",
    "fileIds",
    "imageIds",
    "coverImageId",
    "moderationReason",
    "submittedAt",
    "reviewedAt",
    "archivedAt",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    sellerId: { bsonType: "objectId" },
    categoryId: { bsonType: "objectId" },
    title: { bsonType: "string" },
    slug: { bsonType: "string" },
    summary: { bsonType: "string" },
    description: { bsonType: "string" },
    tags: { bsonType: "array", items: { bsonType: "string" }, maxItems: 10 },
    priceMinor: { bsonType: numberTypes, minimum: 1 },
    // Optional "was" price shown struck through on the storefront. Buyers are
    // always charged priceMinor; this value is never used for totals.
    compareAtPriceMinor: {
      anyOf: [{ bsonType: numberTypes, minimum: 1 }, { bsonType: "null" }],
    },
    // Short highlight bullets shown on the product page (e.g. "Fully Responsive").
    features: { bsonType: "array", items: { bsonType: "string" }, maxItems: 6 },
    currency: { bsonType: "string" },
    licenseType: { enum: ["personal", "commercial", "extended"] },
    status: {
      enum: ["draft", "pending_review", "approved", "rejected", "archived"],
    },
    revision: { bsonType: numberTypes, minimum: 1 },
    featured: { bsonType: "bool" },
    ratingAvg: { bsonType: numberTypes, minimum: 0, maximum: 5 },
    ratingCount: { bsonType: numberTypes, minimum: 0 },
    totalSales: { bsonType: numberTypes, minimum: 0 },
    fileIds: { bsonType: "array", items: { bsonType: "objectId" }, maxItems: 5 },
    imageIds: { bsonType: "array", items: { bsonType: "objectId" }, maxItems: 8 },
    coverImageId: { bsonType: objectIdOrNull },
    moderationReason: { bsonType: stringOrNull },
    submittedAt: { bsonType: dateOrNull },
    reviewedAt: { bsonType: dateOrNull },
    archivedAt: { bsonType: dateOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

// Private digital product files. storageKey is internal-only and must never be
// serialized into any API response.
const productFileValidator = {
  bsonType: "object",
  required: [
    "productId",
    "sellerId",
    "storageKey",
    "originalName",
    "extension",
    "mimeType",
    "sizeBytes",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    productId: { bsonType: "objectId" },
    sellerId: { bsonType: "objectId" },
    storageKey: { bsonType: "string" },
    originalName: { bsonType: "string" },
    extension: { bsonType: "string" },
    mimeType: { bsonType: "string" },
    sizeBytes: { bsonType: numberTypes, minimum: 1 },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

// Product preview images. New ImgBB-backed images store the canonical direct
// URL and provider metadata; legacy/local images keep storageKey and are served
// through /api/v1/media/images/:id.
const productImageValidator = {
  bsonType: "object",
  required: [
    "productId",
    "sellerId",
    "originalName",
    "extension",
    "mimeType",
    "sizeBytes",
    "alt",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    productId: { bsonType: "objectId" },
    sellerId: { bsonType: "objectId" },
    // Legacy/local storage reference, retained on migrated docs for rollback.
    storageKey: { bsonType: "string" },
    // ImgBB metadata. Only canonical i.ibb.co direct URLs are accepted.
    provider: { enum: ["imgbb"] },
    url: { bsonType: "string", pattern: "^https://i\\.ibb\\.co/[^\\s?#]+$" },
    providerId: { bsonType: "string" },
    width: { bsonType: numberTypes, minimum: 1 },
    height: { bsonType: numberTypes, minimum: 1 },
    originalName: { bsonType: "string" },
    extension: { bsonType: "string" },
    mimeType: { bsonType: "string" },
    sizeBytes: { bsonType: numberTypes, minimum: 1 },
    alt: { bsonType: "string" },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const orderItemValidator = {
  bsonType: "object",
  required: [
    "productId",
    "sellerId",
    "titleSnapshot",
    "priceMinor",
    "quantity",
    "subtotalMinor",
    "discountMinor",
    "licenseTypeSnapshot",
    "commissionMinor",
    "sellerEarningsMinor",
  ],
  properties: {
    productId: { bsonType: "objectId" },
    sellerId: { bsonType: "objectId" },
    titleSnapshot: { bsonType: "string" },
    priceMinor: { bsonType: numberTypes, minimum: 1 },
    quantity: { bsonType: numberTypes, enum: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
    // Net line total after the item's share of any order discount (at least 1 minor unit).
    subtotalMinor: { bsonType: numberTypes, minimum: 1 },
    discountMinor: { bsonType: numberTypes, minimum: 0 },
    licenseTypeSnapshot: { enum: ["personal", "commercial", "extended"] },
    commissionMinor: { bsonType: numberTypes, minimum: 0 },
    sellerEarningsMinor: { bsonType: numberTypes, minimum: 0 },
  },
};

const orderValidator = {
  bsonType: "object",
  required: [
    "orderNumber",
    "buyerUserId",
    "items",
    "currency",
    "subtotalMinor",
    "discountMinor",
    "discountCode",
    "totalMinor",
    "status",
    "paidAt",
    "cancelledAt",
    "cancelReason",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    orderNumber: { bsonType: "string" },
    buyerUserId: { bsonType: "objectId" },
    items: { bsonType: "array", minItems: 1, items: orderItemValidator },
    currency: { bsonType: "string" },
    subtotalMinor: { bsonType: numberTypes, minimum: 1 },
    discountMinor: { bsonType: numberTypes, minimum: 0 },
    discountCode: { bsonType: stringOrNull },
    totalMinor: { bsonType: numberTypes, minimum: 1 },
    status: { enum: ["pending_payment", "paid", "cancelled", "refunded"] },
    paidAt: { bsonType: dateOrNull },
    cancelledAt: { bsonType: dateOrNull },
    cancelReason: { bsonType: stringOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const paymentValidator = {
  bsonType: "object",
  required: [
    "orderId",
    "buyerUserId",
    "provider",
    "providerReference",
    "gatewayTransactionId",
    "gatewayValidationId",
    "amountMinor",
    "currency",
    "status",
    "failureCode",
    "paidAt",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    orderId: { bsonType: "objectId" },
    buyerUserId: { bsonType: "objectId" },
    provider: { enum: ["sslcommerz"] },
    providerReference: { bsonType: stringOrNull },
    gatewayTransactionId: { bsonType: stringOrNull },
    gatewayValidationId: { bsonType: stringOrNull },
    amountMinor: { bsonType: numberTypes, minimum: 1 },
    currency: { bsonType: "string" },
    status: { enum: ["pending", "processing", "succeeded", "failed", "expired"] },
    failureCode: { bsonType: stringOrNull },
    paidAt: { bsonType: dateOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

// One audit row per SSLCommerz hosted-session attempt (unique tran_id). Stores only
// normalized identifiers/results; never raw gateway responses or credentials.
const paymentAttemptValidator = {
  bsonType: "object",
  required: [
    "orderId",
    "paymentId",
    "buyerUserId",
    "provider",
    "tranId",
    "amountMinor",
    "currency",
    "status",
    "sessionKey",
    "gatewayUrl",
    "gatewayTransactionId",
    "gatewayValidationId",
    "verificationResult",
    "verificationAttempts",
    "failureCode",
    "verifiedAt",
    "completedAt",
    "expiresAt",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    orderId: { bsonType: "objectId" },
    paymentId: { bsonType: "objectId" },
    buyerUserId: { bsonType: "objectId" },
    provider: { enum: ["sslcommerz"] },
    tranId: { bsonType: "string" },
    amountMinor: { bsonType: numberTypes, minimum: 1 },
    currency: { bsonType: "string" },
    status: {
      enum: [
        "initiating",
        "pending",
        "succeeded",
        "failed",
        "cancelled",
        "init_failed",
        "expired",
        "duplicate",
      ],
    },
    sessionKey: { bsonType: stringOrNull },
    gatewayUrl: { bsonType: stringOrNull },
    gatewayTransactionId: { bsonType: stringOrNull },
    gatewayValidationId: { bsonType: stringOrNull },
    verificationResult: {
      enum: ["not_checked", "valid", "invalid", "unavailable", "duplicate"],
    },
    verificationAttempts: { bsonType: numberTypes, minimum: 0 },
    failureCode: { bsonType: stringOrNull },
    verifiedAt: { bsonType: dateOrNull },
    completedAt: { bsonType: dateOrNull },
    expiresAt: { bsonType: dateOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const discountValidator = {
  bsonType: "object",
  required: [
    "code",
    "type",
    "percentBps",
    "amountMinor",
    "currency",
    "minSubtotalMinor",
    "isActive",
    "startsAt",
    "endsAt",
    "maxRedemptions",
    "redemptionCount",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    code: { bsonType: "string" },
    type: { enum: ["percent", "fixed"] },
    percentBps: { bsonType: [...numberTypes, "null"], minimum: 1, maximum: 10_000 },
    amountMinor: { bsonType: [...numberTypes, "null"], minimum: 1 },
    currency: { bsonType: "string" },
    minSubtotalMinor: { bsonType: numberTypes, minimum: 0 },
    isActive: { bsonType: "bool" },
    startsAt: { bsonType: dateOrNull },
    endsAt: { bsonType: dateOrNull },
    maxRedemptions: { bsonType: [...numberTypes, "null"], minimum: 1 },
    redemptionCount: { bsonType: numberTypes, minimum: 0 },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

// Access grants created only by verified payment settlement. Unique per order item;
// downloads additionally require the owning buyer and a paid order.
const entitlementValidator = {
  bsonType: "object",
  required: [
    "orderId",
    "buyerUserId",
    "productId",
    "sellerId",
    "status",
    "grantedAt",
    "revokedAt",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    orderId: { bsonType: "objectId" },
    buyerUserId: { bsonType: "objectId" },
    productId: { bsonType: "objectId" },
    sellerId: { bsonType: "objectId" },
    status: { enum: ["active", "revoked"] },
    grantedAt: { bsonType: "date" },
    revokedAt: { bsonType: dateOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

const reviewValidator = {
  bsonType: "object",
  required: [
    "productId",
    "buyerUserId",
    "orderId",
    "rating",
    "title",
    "body",
    "status",
    "moderationReason",
    "moderatedAt",
    "editedAt",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    productId: { bsonType: "objectId" },
    buyerUserId: { bsonType: "objectId" },
    orderId: { bsonType: "objectId" },
    rating: { bsonType: numberTypes, minimum: 1, maximum: 5 },
    title: { bsonType: "string" },
    body: { bsonType: "string" },
    status: { enum: ["published", "hidden", "removed"] },
    moderationReason: { bsonType: stringOrNull },
    moderatedAt: { bsonType: dateOrNull },
    editedAt: { bsonType: dateOrNull },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
  },
};

// Buyer product-file download audit trail. One record per successful download;
// never stores bytes, storage keys, or public URLs.
const downloadEventValidator = {
  bsonType: "object",
  required: ["buyerUserId", "orderId", "productId", "fileId", "downloadedAt", "createdAt"],
  properties: {
    _id: { bsonType: "objectId" },
    buyerUserId: { bsonType: "objectId" },
    orderId: { bsonType: "objectId" },
    productId: { bsonType: "objectId" },
    fileId: { bsonType: "objectId" },
    downloadedAt: { bsonType: "date" },
    createdAt: { bsonType: "date" },
  },
};

export const collectionDefinitions = [
  {
    name: COLLECTIONS.users,
    validator: userValidator,
    indexes: [
      // Name matches the index Better Auth's MongoDB adapter derives for the unique email field.
      { key: { email: 1 }, name: "users_email_uidx", unique: true },
      { key: { role: 1, status: 1 }, name: "users_role_status" },
      { key: { createdAt: -1 }, name: "users_created_at" },
    ],
  },
  {
    name: COLLECTIONS.sessions,
    validator: sessionValidator,
    indexes: [
      { key: { token: 1 }, name: "sessions_token_uidx", unique: true },
      { key: { userId: 1 }, name: "sessions_userId_idx" },
      { key: { expiresAt: 1 }, name: "sessions_expires_at" },
    ],
  },
  {
    name: COLLECTIONS.accounts,
    validator: accountValidator,
    indexes: [
      { key: { userId: 1 }, name: "accounts_userId_idx" },
      { key: { providerId: 1, accountId: 1 }, name: "accounts_provider_account" },
    ],
  },
  {
    name: COLLECTIONS.verifications,
    validator: verificationValidator,
    indexes: [{ key: { identifier: 1 }, name: "verifications_identifier_idx" }],
  },
  {
    name: COLLECTIONS.sellerApplications,
    validator: sellerApplicationValidator,
    indexes: [
      { key: { userId: 1 }, name: "seller_applications_user_unique", unique: true },
      { key: { slug: 1 }, name: "seller_applications_slug_unique", unique: true },
      { key: { status: 1, createdAt: -1 }, name: "seller_applications_status_created" },
    ],
  },
  {
    name: COLLECTIONS.categories,
    validator: categoryValidator,
    indexes: [
      { key: { slug: 1 }, name: "categories_slug_unique", unique: true },
      { key: { parentId: 1, sortOrder: 1 }, name: "categories_parent_sort" },
      { key: { isActive: 1, sortOrder: 1 }, name: "categories_active_sort" },
    ],
  },
  {
    name: COLLECTIONS.products,
    validator: productValidator,
    indexes: [
      { key: { slug: 1 }, name: "products_slug_unique", unique: true },
      { key: { status: 1, sellerId: 1, createdAt: -1 }, name: "products_status_seller_created" },
      {
        key: { status: 1, categoryId: 1, createdAt: -1 },
        name: "products_status_category_created",
      },
      { key: { status: 1, priceMinor: 1, _id: 1 }, name: "products_status_price" },
      { key: { status: 1, ratingAvg: -1, _id: -1 }, name: "products_status_rating" },
      { key: { status: 1, createdAt: -1, _id: -1 }, name: "products_status_created" },
      { key: { status: 1, title: 1, _id: 1 }, name: "products_status_title" },
      { key: { status: 1, featured: 1, createdAt: -1, _id: -1 }, name: "products_status_featured" },
      { key: { status: 1, totalSales: -1, _id: -1 }, name: "products_status_trending" },
      {
        key: { title: "text", summary: "text", description: "text", tags: "text" },
        name: "products_text",
      },
    ],
  },
  {
    name: COLLECTIONS.productFiles,
    validator: productFileValidator,
    indexes: [
      { key: { productId: 1, createdAt: 1, _id: 1 }, name: "product_files_product_created" },
      { key: { sellerId: 1, createdAt: -1 }, name: "product_files_seller_created" },
      // Supports public catalog file-type filters and distinct productId lookups.
      { key: { extension: 1, productId: 1 }, name: "product_files_extension_product" },
    ],
  },
  {
    name: COLLECTIONS.productImages,
    validator: productImageValidator,
    indexes: [
      { key: { productId: 1, createdAt: 1, _id: 1 }, name: "product_images_product_created" },
      { key: { sellerId: 1, createdAt: -1 }, name: "product_images_seller_created" },
    ],
  },
  {
    name: COLLECTIONS.orders,
    validator: orderValidator,
    indexes: [
      { key: { orderNumber: 1 }, name: "orders_number_unique", unique: true },
      { key: { buyerUserId: 1, createdAt: -1, _id: -1 }, name: "orders_buyer_created" },
      { key: { status: 1, createdAt: -1, _id: -1 }, name: "orders_status_created" },
      // Supports paid-revenue dashboard aggregations and seller sales reports.
      { key: { status: 1, paidAt: -1, _id: -1 }, name: "orders_status_paid_at" },
      { key: { "items.productId": 1, status: 1 }, name: "orders_item_product_status" },
      { key: { "items.sellerId": 1, status: 1 }, name: "orders_item_seller_status" },
    ],
  },
  {
    name: COLLECTIONS.payments,
    validator: paymentValidator,
    indexes: [
      { key: { orderId: 1 }, name: "payments_order_unique", unique: true },
      { key: { buyerUserId: 1, createdAt: -1 }, name: "payments_buyer_created" },
      {
        key: { provider: 1, providerReference: 1 },
        name: "payments_provider_reference_unique",
        unique: true,
        partialFilterExpression: { providerReference: { $type: "string" } },
      },
      { key: { status: 1, createdAt: -1 }, name: "payments_status_created" },
    ],
  },
  {
    name: COLLECTIONS.paymentAttempts,
    validator: paymentAttemptValidator,
    indexes: [
      { key: { tranId: 1 }, name: "payment_attempts_tran_unique", unique: true },
      { key: { orderId: 1, createdAt: -1 }, name: "payment_attempts_order_created" },
      { key: { paymentId: 1, createdAt: -1 }, name: "payment_attempts_payment_created" },
      { key: { gatewayTransactionId: 1 }, name: "payment_attempts_gateway_transaction" },
      { key: { status: 1, createdAt: -1 }, name: "payment_attempts_status_created" },
    ],
  },
  {
    name: COLLECTIONS.discounts,
    validator: discountValidator,
    indexes: [
      { key: { code: 1 }, name: "discounts_code_unique", unique: true },
      { key: { isActive: 1, startsAt: 1, endsAt: 1 }, name: "discounts_active_window" },
    ],
  },
  {
    name: COLLECTIONS.entitlements,
    validator: entitlementValidator,
    indexes: [
      {
        key: { orderId: 1, productId: 1 },
        name: "entitlements_order_product_unique",
        unique: true,
      },
      { key: { buyerUserId: 1, status: 1, grantedAt: -1 }, name: "entitlements_buyer_status" },
      { key: { orderId: 1 }, name: "entitlements_order" },
    ],
  },
  {
    name: COLLECTIONS.reviews,
    validator: reviewValidator,
    indexes: [
      {
        key: { productId: 1, buyerUserId: 1 },
        name: "reviews_product_buyer_unique",
        unique: true,
      },
      {
        key: { productId: 1, status: 1, createdAt: -1, _id: -1 },
        name: "reviews_product_status_created",
      },
      { key: { status: 1, createdAt: -1 }, name: "reviews_status_created" },
    ],
  },
  {
    name: COLLECTIONS.downloadEvents,
    validator: downloadEventValidator,
    indexes: [
      { key: { buyerUserId: 1, downloadedAt: -1 }, name: "download_events_buyer_downloaded" },
      {
        key: { buyerUserId: 1, orderId: 1, productId: 1, fileId: 1, downloadedAt: -1 },
        name: "download_events_file_downloaded",
      },
    ],
  },
];
