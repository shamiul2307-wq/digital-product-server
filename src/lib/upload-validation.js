import { ApiError } from "./api-error.js";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILE_NAME_LENGTH = 180;

const IMAGE_TYPES = Object.freeze({
  jpg: { extension: "jpg", mimeType: "image/jpeg" },
  jpeg: { extension: "jpg", mimeType: "image/jpeg" },
  png: { extension: "png", mimeType: "image/png" },
  webp: { extension: "webp", mimeType: "image/webp" },
});

/**
 * Allowed private digital product formats. Delivered bytes must match the
 * declared extension via magic numbers (or a text sanity check for plain text).
 */
const FILE_TYPES = Object.freeze({
  pdf: { extension: "pdf", mimeType: "application/pdf", kind: "pdf" },
  zip: { extension: "zip", mimeType: "application/zip", kind: "zip" },
  epub: { extension: "epub", mimeType: "application/epub+zip", kind: "zip" },
  docx: {
    extension: "docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    kind: "zip",
  },
  xlsx: {
    extension: "xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    kind: "zip",
  },
  pptx: {
    extension: "pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    kind: "zip",
  },
  fig: { extension: "fig", mimeType: "application/octet-stream", kind: "zip" },
  sketch: { extension: "sketch", mimeType: "application/octet-stream", kind: "zip" },
  mp3: { extension: "mp3", mimeType: "audio/mpeg", kind: "mp3" },
  wav: { extension: "wav", mimeType: "audio/wav", kind: "wav" },
  mp4: { extension: "mp4", mimeType: "video/mp4", kind: "mp4" },
  png: { extension: "png", mimeType: "image/png", kind: "png" },
  jpg: { extension: "jpg", mimeType: "image/jpeg", kind: "jpeg" },
  jpeg: { extension: "jpg", mimeType: "image/jpeg", kind: "jpeg" },
  webp: { extension: "webp", mimeType: "image/webp", kind: "webp" },
  gif: { extension: "gif", mimeType: "image/gif", kind: "gif" },
  txt: { extension: "txt", mimeType: "text/plain", kind: "text" },
  md: { extension: "md", mimeType: "text/markdown", kind: "text" },
  csv: { extension: "csv", mimeType: "text/csv", kind: "text" },
  json: { extension: "json", mimeType: "application/json", kind: "json" },
});

export const ALLOWED_IMAGE_EXTENSIONS = Object.freeze(Object.keys(IMAGE_TYPES));
export const ALLOWED_FILE_EXTENSIONS = Object.freeze(Object.keys(FILE_TYPES));

function invalidFileName(message = "Provide a valid file name in the X-File-Name header.") {
  return new ApiError(422, "INVALID_FILE_NAME", message);
}

/**
 * Decodes the URL-encoded X-File-Name header, strips any directory component a
 * browser or client may include, and splits out the lower-case extension.
 */
export function parseUploadFileName(headerValue) {
  if (typeof headerValue !== "string" || headerValue.trim().length === 0) {
    throw invalidFileName("X-File-Name header is required.");
  }

  if (headerValue.length > 1024) {
    throw invalidFileName();
  }

  let decoded;
  try {
    decoded = decodeURIComponent(headerValue);
  } catch {
    throw invalidFileName("X-File-Name header is not valid URL-encoded text.");
  }

  if (
    decoded.length === 0 ||
    decoded.length > MAX_FILE_NAME_LENGTH ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(decoded) ||
    /[\\/]/.test(decoded)
  ) {
    throw invalidFileName();
  }

  const trimmed = decoded.trim();

  if (trimmed.length === 0 || trimmed === "." || trimmed === ".." || trimmed.startsWith(".")) {
    throw invalidFileName();
  }

  const dotIndex = trimmed.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === trimmed.length - 1) {
    throw invalidFileName("The file name must include an extension.");
  }

  const base = trimmed.slice(0, dotIndex).trim();
  const extension = trimmed.slice(dotIndex + 1).toLowerCase();

  if (base.length === 0 || !/^[a-z0-9]+$/.test(extension)) {
    throw invalidFileName();
  }

  return { originalName: trimmed, base, extension };
}

function startsWith(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) {
    return false;
  }

  return bytes.every((byte, index) => buffer[offset + index] === byte);
}

function ascii(buffer, start, length) {
  if (buffer.length < start + length) {
    return "";
  }

  return buffer.subarray(start, start + length).toString("latin1");
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function matchesKind(kind, buffer) {
  switch (kind) {
    case "jpeg":
      return startsWith(buffer, [0xff, 0xd8, 0xff]);
    case "png":
      return startsWith(buffer, PNG_SIGNATURE);
    case "gif":
      return /^GIF8[79]a$/.test(ascii(buffer, 0, 6));
    case "webp":
      return ascii(buffer, 0, 4) === "RIFF" && ascii(buffer, 8, 4) === "WEBP";
    case "pdf":
      return ascii(buffer, 0, 5) === "%PDF-";
    case "zip":
      return (
        startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) ||
        startsWith(buffer, [0x50, 0x4b, 0x05, 0x06]) ||
        startsWith(buffer, [0x50, 0x4b, 0x07, 0x08])
      );
    case "mp3":
      return (
        ascii(buffer, 0, 3) === "ID3" ||
        (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
      );
    case "wav":
      return ascii(buffer, 0, 4) === "RIFF" && ascii(buffer, 8, 4) === "WAVE";
    case "mp4":
      return ascii(buffer, 4, 4) === "ftyp";
    case "text":
      return !buffer.includes(0);
    case "json": {
      if (buffer.includes(0)) {
        return false;
      }
      try {
        JSON.parse(buffer.toString("utf8"));
        return true;
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

function assertBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ApiError(422, "FILE_EMPTY", "The uploaded file is empty.");
  }
}

export function validateImageUpload(buffer, headerValue) {
  assertBuffer(buffer);
  const { originalName, extension } = parseUploadFileName(headerValue);
  const type = IMAGE_TYPES[extension];

  if (!type) {
    throw new ApiError(
      422,
      "IMAGE_TYPE_NOT_ALLOWED",
      "Product images must be JPG, PNG, or WebP files.",
      [
        {
          allowedExtensions: [...new Set(Object.values(IMAGE_TYPES).map((item) => item.extension))],
        },
      ],
    );
  }

  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new ApiError(
      413,
      "IMAGE_TOO_LARGE",
      `Product images cannot exceed ${MAX_IMAGE_BYTES / (1024 * 1024)} MB.`,
    );
  }

  if (!matchesKind(type.extension === "jpg" ? "jpeg" : type.extension, buffer)) {
    throw new ApiError(
      422,
      "IMAGE_CONTENT_MISMATCH",
      "The image content does not match its file extension.",
    );
  }

  return {
    originalName,
    extension: type.extension,
    mimeType: type.mimeType,
    sizeBytes: buffer.length,
  };
}

export function validateProductFileUpload(buffer, headerValue) {
  assertBuffer(buffer);
  const { originalName, extension } = parseUploadFileName(headerValue);
  const type = FILE_TYPES[extension];

  if (!type) {
    throw new ApiError(
      422,
      "FILE_TYPE_NOT_ALLOWED",
      "This file type cannot be sold as a digital product.",
      [
        {
          allowedExtensions: [...new Set(Object.values(FILE_TYPES).map((item) => item.extension))],
        },
      ],
    );
  }

  if (buffer.length > MAX_FILE_BYTES) {
    throw new ApiError(
      413,
      "FILE_TOO_LARGE",
      `Product files cannot exceed ${MAX_FILE_BYTES / (1024 * 1024)} MB.`,
    );
  }

  if (!matchesKind(type.kind, buffer)) {
    throw new ApiError(
      422,
      "FILE_CONTENT_MISMATCH",
      "The file content does not match its extension.",
    );
  }

  return {
    originalName,
    extension: type.extension,
    mimeType: type.mimeType,
    sizeBytes: buffer.length,
  };
}
