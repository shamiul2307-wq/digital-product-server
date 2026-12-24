import { cloudinaryReferenceForStorageKey } from "../src/lib/storage/cloudinary-storage.js";

export const CLOUDINARY_TEST_CONFIG = Object.freeze({
  CLOUDINARY_CLOUD_NAME: "pixelmart-test-cloud",
  CLOUDINARY_API_KEY: "123456789012345",
  CLOUDINARY_API_SECRET: "test-api-secret-00000000000000000000",
  CLOUDINARY_ASSET_PREFIX: "pixelmart",
});

export function cloudinaryNotFoundError() {
  return Object.assign(new Error("Resource not found"), { http_code: 404 });
}

function identityFor({ resourceType, type, publicId }) {
  return `${resourceType}/${type}/${publicId}`;
}

function resourceFromAsset(asset) {
  return {
    publicId: asset.publicId,
    resourceType: asset.resourceType,
    type: asset.type,
    format: asset.format,
    bytes: asset.metadataBytes ?? asset.body.length,
    version: asset.version ?? 1,
  };
}

/**
 * In-memory Cloudinary client fake for adapter and migration tests. It mirrors
 * the injectable client interface (`ping`, `getResource`, `upload`, `download`,
 * `destroy`) and never makes network calls or uses real credentials.
 */
export class FakeCloudinaryClient {
  constructor() {
    this.objects = new Map();
    this.calls = [];
    this.failPing = false;
    this.failAllUploads = false;
    this.failUploadPublicIds = new Set();
    this.truncateUploadPublicIds = new Set();
    this.wrongFormatUploadPublicIds = new Set();
    this.uploadMetadataOverrides = new Map();
    this.failResourcePublicIds = new Set();
    this.failResourceWhenPresentPublicIds = new Set();
    this.failDownloadPublicIds = new Set();
    this.corruptDownloadPublicIds = new Set();
    this.failDestroyPublicIds = new Set();
  }

  seedReference(reference, { body, format = reference.format, metadataBytes } = {}) {
    const asset = {
      resourceType: reference.resourceType,
      type: reference.type,
      publicId: reference.publicId,
      format,
      body: Buffer.from(body),
      metadataBytes,
      version: 1,
    };
    this.objects.set(identityFor(reference), asset);
    return reference;
  }

  seedByStorageKey(
    storageKey,
    { body, format, metadataBytes, prefix = CLOUDINARY_TEST_CONFIG.CLOUDINARY_ASSET_PREFIX } = {},
  ) {
    const reference = cloudinaryReferenceForStorageKey(storageKey, prefix);
    return this.seedReference(reference, { body, format, metadataBytes });
  }

  getAsset(reference) {
    return this.objects.get(identityFor(reference)) ?? null;
  }

  getAssetByStorageKey(storageKey, prefix = CLOUDINARY_TEST_CONFIG.CLOUDINARY_ASSET_PREFIX) {
    const reference = cloudinaryReferenceForStorageKey(storageKey, prefix);
    return this.getAsset(reference);
  }

  callsOfType(type) {
    return this.calls.filter((call) => call.type === type);
  }

  async ping() {
    this.calls.push({ type: "ping" });
    if (this.failPing) {
      throw new Error("Simulated Cloudinary ping failure");
    }
    return { status: "ok" };
  }

  async getResource(reference) {
    this.calls.push({
      type: "getResource",
      resourceType: reference.resourceType,
      deliveryType: reference.type,
      publicId: reference.publicId,
      format: reference.format,
    });

    if (this.failResourcePublicIds.has(reference.publicId)) {
      throw new Error("Simulated Cloudinary resource lookup failure");
    }

    const asset = this.getAsset(reference);
    if (!asset) {
      return null;
    }

    if (this.failResourceWhenPresentPublicIds.has(reference.publicId)) {
      throw new Error("Simulated Cloudinary metadata lookup failure");
    }

    const resource = resourceFromAsset(asset);
    const override = this.uploadMetadataOverrides.get(reference.publicId);
    if (override?.bytes !== undefined) {
      resource.bytes = override.bytes;
    }
    if (override?.format !== undefined) {
      resource.format = override.format;
    }
    return resource;
  }

  async upload({ buffer, resourceType, type, publicId, format, filename }) {
    this.calls.push({
      type: "upload",
      resourceType,
      deliveryType: type,
      publicId,
      format,
      filename,
      buffer: Buffer.from(buffer),
    });

    if (this.failAllUploads || this.failUploadPublicIds.has(publicId)) {
      throw new Error("Simulated Cloudinary upload failure");
    }

    const key = identityFor({ resourceType, type, publicId });
    if (this.objects.has(key)) {
      throw Object.assign(new Error("Resource already exists"), { http_code: 409 });
    }

    let body = Buffer.from(buffer);
    if (this.truncateUploadPublicIds.has(publicId) && body.length > 0) {
      body = body.subarray(0, body.length - 1);
    }

    let storedFormat = format;
    if (this.wrongFormatUploadPublicIds.has(publicId)) {
      storedFormat = format === "png" ? "jpg" : "png";
    }

    const asset = {
      resourceType,
      type,
      publicId,
      format: storedFormat,
      body,
      version: 1,
    };
    this.objects.set(key, asset);
    return resourceFromAsset(asset);
  }

  async download({ resourceType, type, publicId }) {
    this.calls.push({
      type: "download",
      resourceType,
      deliveryType: type,
      publicId,
    });

    if (this.failDownloadPublicIds.has(publicId)) {
      throw new Error("Simulated Cloudinary download failure");
    }

    const asset = this.getAsset({ resourceType, type, publicId });
    if (!asset) {
      throw cloudinaryNotFoundError();
    }

    const body = Buffer.from(asset.body);
    if (this.corruptDownloadPublicIds.has(publicId) && body.length > 0) {
      body[0] ^= 0xff;
    }
    return body;
  }

  async destroy({ resourceType, type, publicId }) {
    this.calls.push({
      type: "destroy",
      resourceType,
      deliveryType: type,
      publicId,
    });

    if (this.failDestroyPublicIds.has(publicId)) {
      throw new Error("Simulated Cloudinary destroy failure");
    }

    return {
      result: this.objects.delete(identityFor({ resourceType, type, publicId }))
        ? "ok"
        : "not found",
    };
  }
}
