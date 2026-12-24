import cloudinary from "cloudinary";
import { DEFAULT_CLOUDINARY_ASSET_PREFIX, validateCloudinaryConfig } from "./cloudinary-config.js";
import {
  assertStorageKey,
  createStorageKey,
  storageAreaForKey,
  StorageObjectNotFoundError,
} from "./storage-utils.js";

const DELIVERY_TYPE = "private";

function safeReference(reference) {
  return Object.freeze({
    storageKey: reference.storageKey,
    area: reference.area,
    resourceType: reference.resourceType,
    type: DELIVERY_TYPE,
    publicId: reference.publicId,
    format: reference.format,
    filename: reference.filename,
  });
}

/**
 * Deterministically maps an existing storage key to a private Cloudinary asset.
 * Image public IDs omit the extension (Cloudinary stores it as `format`), while
 * raw assets keep the extension as part of their public ID.
 */
export function cloudinaryReferenceForStorageKey(
  storageKey,
  prefix = DEFAULT_CLOUDINARY_ASSET_PREFIX,
) {
  const key = assertStorageKey(storageKey);
  const area = storageAreaForKey(key);
  const filename = key.slice(key.indexOf("/") + 1);
  const dotIndex = filename.lastIndexOf(".");
  const baseName = filename.slice(0, dotIndex);
  const extension = filename.slice(dotIndex + 1);
  const assetPrefix = prefix || DEFAULT_CLOUDINARY_ASSET_PREFIX;

  if (area === "images") {
    return safeReference({
      storageKey: key,
      area,
      resourceType: "image",
      publicId: `${assetPrefix}/images/${baseName}`,
      format: extension,
      filename,
    });
  }

  return safeReference({
    storageKey: key,
    area,
    resourceType: "raw",
    publicId: `${assetPrefix}/files/${filename}`,
    format: "",
    filename,
  });
}

export function isCloudinaryNotFoundError(error) {
  if (!error || typeof error !== "object") {
    return false;
  }

  return (
    error.http_code === 404 ||
    error.http_code === "404" ||
    error.statusCode === 404 ||
    error.status === 404 ||
    error.error?.http_code === 404
  );
}

function normalizeResource(result, reference) {
  return Object.freeze({
    publicId: result?.public_id ?? reference.publicId,
    resourceType: result?.resource_type ?? reference.resourceType,
    type: result?.type ?? reference.type,
    format: typeof result?.format === "string" ? result.format : "",
    bytes: Number(result?.bytes),
    version: result?.version,
  });
}

/**
 * Creates the real Cloudinary client wrapper. Every SDK call receives explicit
 * credentials so no global Cloudinary configuration or public URL is exposed.
 * `sdk` and `fetchImpl` are injectable for offline unit tests.
 */
export function createCloudinaryClient(
  sourceConfig,
  { sdk = cloudinary.v2, fetchImpl = globalThis.fetch } = {},
) {
  const config = validateCloudinaryConfig(sourceConfig);
  const auth = Object.freeze({
    cloud_name: config.CLOUDINARY_CLOUD_NAME,
    api_key: config.CLOUDINARY_API_KEY,
    api_secret: config.CLOUDINARY_API_SECRET,
  });

  async function ping() {
    return sdk.api.ping(auth);
  }

  async function getResource(reference) {
    try {
      const result = await sdk.api.resource(reference.publicId, {
        ...auth,
        resource_type: reference.resourceType,
        type: reference.type,
      });
      return normalizeResource(result, reference);
    } catch (error) {
      if (isCloudinaryNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async function upload({ buffer, resourceType, type, publicId, format, filename }) {
    const reference = { resourceType, type, publicId, format, filename };
    const options = {
      ...auth,
      resource_type: resourceType,
      type,
      public_id: publicId,
      overwrite: false,
      unique_filename: false,
      use_filename: false,
    };

    if (resourceType === "raw") {
      options.filename = filename;
    } else if (format) {
      options.format = format;
    }

    const result = await sdk.uploader.upload(buffer, options);
    return normalizeResource(result, reference);
  }

  async function download({ resourceType, type, publicId, format }) {
    const url = sdk.utils.private_download_url(publicId, format || "", {
      ...auth,
      resource_type: resourceType,
      type,
    });

    let response;
    try {
      response = await fetchImpl(url);
    } catch {
      throw new Error("Cloudinary private download request failed.");
    }

    if (!response.ok) {
      const error = new Error("Cloudinary private download was rejected.");
      error.http_code = response.status;
      throw error;
    }

    return Buffer.from(await response.arrayBuffer());
  }

  async function destroy({ resourceType, type, publicId }) {
    return sdk.uploader.destroy(publicId, {
      ...auth,
      resource_type: resourceType,
      type,
      invalidate: true,
    });
  }

  return Object.freeze({
    ping,
    getResource,
    upload,
    download,
    destroy,
  });
}

/**
 * Cloudinary storage adapter. Assets are written as private images or private
 * raw files and are only read server-side after the API's own visibility and
 * entitlement checks. Error messages are generic and never include credentials,
 * public IDs, or signed URLs.
 */
export function createCloudinaryStorageAdapter(sourceConfig, { client } = {}) {
  const config = validateCloudinaryConfig(sourceConfig);
  const cloudinaryClient = client ?? createCloudinaryClient(config);
  const prefix = config.CLOUDINARY_ASSET_PREFIX;

  async function ensureStorageReady() {
    try {
      await cloudinaryClient.ping();
    } catch {
      throw new Error("Cloudinary storage is not ready.");
    }
  }

  async function checkStorageHealth() {
    try {
      await ensureStorageReady();
      return { ok: true, status: "ready" };
    } catch {
      return { ok: false, status: "unavailable" };
    }
  }

  async function saveStoredBuffer(area, extension, buffer) {
    const key = createStorageKey(area, extension);
    const reference = cloudinaryReferenceForStorageKey(key, prefix);

    try {
      await cloudinaryClient.upload({
        buffer,
        resourceType: reference.resourceType,
        type: reference.type,
        publicId: reference.publicId,
        format: reference.format,
        filename: reference.filename,
      });
    } catch {
      throw new Error("Stored object could not be saved.");
    }

    return key;
  }

  async function readStoredBuffer(storageKey) {
    assertStorageKey(storageKey);
    const reference = cloudinaryReferenceForStorageKey(storageKey, prefix);

    try {
      const bytes = await cloudinaryClient.download({
        resourceType: reference.resourceType,
        type: reference.type,
        publicId: reference.publicId,
        format: reference.format,
      });
      return Buffer.from(bytes);
    } catch (error) {
      if (error instanceof StorageObjectNotFoundError || isCloudinaryNotFoundError(error)) {
        throw new StorageObjectNotFoundError();
      }
      throw new Error("Stored object could not be read.");
    }
  }

  async function deleteStoredBuffer(storageKey) {
    if (typeof storageKey !== "string") {
      return;
    }

    let reference;
    try {
      reference = cloudinaryReferenceForStorageKey(storageKey, prefix);
    } catch {
      return;
    }

    await cloudinaryClient
      .destroy({
        resourceType: reference.resourceType,
        type: reference.type,
        publicId: reference.publicId,
      })
      .catch(() => undefined);
  }

  return Object.freeze({
    driver: "cloudinary",
    ensureStorageReady,
    checkStorageHealth,
    saveStoredBuffer,
    readStoredBuffer,
    deleteStoredBuffer,
  });
}
