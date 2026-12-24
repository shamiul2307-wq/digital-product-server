/**
 * PixelMart development seed.
 *
 * Creates a coherent demo marketplace directly in MongoDB using the same
 * document shapes, validators, and indexes as the API:
 *   - 1 admin (ops-provisioned), 4 approved sellers, 7 buyers
 *   - 6 categories (Website Templates, UI Kits, Source Code, Graphics, E-books, Others)
 *   - 17 approved products (10 featured) + 1 pending review
 *   - real preview PNGs and private PDF/ZIP delivery files in UPLOAD_DIR
 *   - 21 paid orders + 1 awaiting payment, with payment records and product sales
 *   - 20 published reviews with recomputed product ratings
 *   - demo seller applications in pending and rejected states
 *
 * Idempotent: every record is matched by a natural key (email, slug,
 * orderNumber, review product+buyer) and only inserted when missing. Rerunning
 * converges roles/ratings and never duplicates orders, sales, or files.
 *
 * Usage (from apps/api or the repo root):
 *   npm run seed -w @pixelmart/api
 *
 * Demo accounts (development only — change before sharing any deployment):
 *   admin  admin@pixelmart.market  PixelAdmin1
 *   seller maya@pixelmart.market   PixelSeller1  (also jonas, priya, andre)
 *   buyer  buyer@pixelmart.market  PixelBuyer1   (also nadia, tom, linh, omar, tessa, ravi)
 */
import { deflateSync } from "node:zlib";
import { ObjectId } from "mongodb";
import { hashPassword } from "better-auth/crypto";
import { closeDatabase, connectToDatabase, getCollection } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { COLLECTIONS } from "../src/db/collections.js";
import { initializeDatabase } from "../src/db/setup.js";
import { saveStoredBuffer } from "../src/lib/file-storage.js";
import { splitSale } from "../src/lib/money.js";
import { validateImageUpload, validateProductFileUpload } from "../src/lib/upload-validation.js";
import { recomputeProductRating } from "../src/modules/reviews/reviews.service.js";

// ---------------------------------------------------------------------------
// Demo credentials
// ---------------------------------------------------------------------------

const DEMO_PASSWORDS = Object.freeze({
  admin: "PixelAdmin1",
  seller: "PixelSeller1",
  buyer: "PixelBuyer1",
});

const DAY_MS = 24 * 60 * 60 * 1000;
const SEED_CURRENCY = env.PLATFORM_CURRENCY;

function daysAgo(now, days) {
  return new Date(now.getTime() - days * DAY_MS);
}

function writeLine(text = "") {
  process.stdout.write(`${text}\n`);
}

// ---------------------------------------------------------------------------
// Small binary helpers: CRC32, PNG encoder, PDF writer, ZIP writer
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function clampByte(value) {
  if (value <= 0) {
    return 0;
  }
  if (value >= 255) {
    return 255;
  }
  return Math.round(value);
}

/** Encodes an RGB8 PNG pixel-by-pixel; paint receives normalized coordinates. */
function encodePng(width, height, paint) {
  const stride = width * 3 + 1;
  const raw = Buffer.allocUnsafe(stride * height);
  const out = [0, 0, 0];
  const aspect = width / height;

  for (let y = 0; y < height; y += 1) {
    const v = (y + 0.5) / height;
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const u = (x + 0.5) / width;
      paint({ u, v, px: u * aspect, py: v, aspect, out });
      const offset = rowStart + 1 + x * 3;
      raw[offset] = clampByte(out[0]);
      raw[offset + 1] = clampByte(out[1]);
      raw[offset + 2] = clampByte(out[2]);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function ascii(text) {
  return Buffer.from(text, "latin1");
}

/** Builds a small valid single-page PDF with Helvetica text. */
function buildPdf(title, lines) {
  const escape = (text) => text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const content = [
    "BT",
    "/F1 22 Tf",
    "56 760 Td",
    `(${escape(title)}) Tj`,
    "/F1 11 Tf",
    "16 TL",
    "0 -34 Td",
    `(${escape("PixelMart digital product - licensed download")}) Tj`,
    "T*",
    `(${escape("")}) Tj`,
  ];
  for (const line of lines) {
    content.push(`T* (${escape(line)}) Tj`);
  }
  content.push("ET");
  const stream = content.join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    pdf += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return ascii(pdf);
}

/** Builds a valid ZIP archive (stored entries, UTF-8 names, fixed timestamp). */
function buildZip(entries) {
  const dosTime = (12 << 11) | (0 << 5) | 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 15;
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

// ---------------------------------------------------------------------------
// Procedural preview artwork (1000 x 625 PNG per product)
// ---------------------------------------------------------------------------

const COVER_WIDTH = 1000;
const COVER_HEIGHT = 625;

function rgb(hexColor) {
  const value = hexColor.replace("#", "");
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
  ];
}

function mix(a, b, t, out) {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
}

function setColor(out, color) {
  out[0] = color[0];
  out[1] = color[1];
  out[2] = color[2];
}

function insideRoundedRect(px, py, x, y, width, height, radius) {
  const qx = Math.abs(px - (x + width / 2)) - (width / 2 - radius);
  const qy = Math.abs(py - (y + height / 2)) - (height / 2 - radius);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius <= 0;
}

const GLYPH_SCALE = 0.077;
const GLYPH_A = ["01110", "10001", "10001", "11111", "10001", "10001", "10001"];
const GLYPH_LOWER_A = ["00000", "00000", "01110", "00001", "01111", "10001", "01111"];

function glyphPixel(bitmap, originX, originY, px, py) {
  const col = Math.floor((px - originX) / GLYPH_SCALE);
  const row = Math.floor((py - originY) / GLYPH_SCALE);
  if (col < 0 || col >= 5 || row < 0 || row >= 7) {
    return false;
  }
  return bitmap[row][col] === "1";
}

const MOTIFS = {
  grid(palette) {
    const bg1 = rgb(palette.bg1);
    const bg2 = rgb(palette.bg2);
    const card = rgb(palette.card);
    const ink = rgb(palette.ink);
    const accent = rgb(palette.accent);
    const soft = rgb(palette.soft);
    const tiles = [soft, accent, card, ink];

    return ({ u, v, px, py, out }) => {
      mix(bg1, bg2, v, out);
      const x = 0.22;
      const y = 0.15;
      const width = 1.16;
      const height = 0.7;
      const radius = 0.045;

      if (insideRoundedRect(px - 0.03, py - 0.035, x, y, width, height, radius)) {
        setColor(out, ink);
      }
      if (!insideRoundedRect(px, py, x, y, width, height, radius)) {
        return;
      }

      setColor(out, card);
      // Title bar
      if (py > y && py < y + 0.115 && px > x && px < x + width) {
        setColor(out, ink);
        for (let dot = 0; dot < 3; dot += 1) {
          if (Math.hypot(px - (x + 0.09 + dot * 0.055), py - (y + 0.0575)) < 0.018) {
            setColor(out, dot === 0 ? accent : soft);
          }
        }
      }

      // Tile grid
      const gridX = x + 0.07;
      const gridY = y + 0.18;
      const gridW = width - 0.14;
      const gridH = height - 0.26;
      const gap = 0.03;
      const cols = 4;
      const rows = 2;
      const tileW = (gridW - gap * (cols - 1)) / cols;
      const tileH = (gridH - gap * (rows - 1)) / rows;

      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
          const tx = gridX + col * (tileW + gap);
          const ty = gridY + row * (tileH + gap);
          if (px >= tx && px <= tx + tileW && py >= ty && py <= ty + tileH) {
            const order = [0, 1, 2, 0, 2, 3, 0, 1];
            setColor(out, tiles[order[row * cols + col]]);
            // Little inner bar inside each tile for a UI-card feel
            if (
              py > ty + tileH * 0.62 &&
              py < ty + tileH * 0.7 &&
              px > tx + 0.035 &&
              px < tx + tileW * 0.55
            ) {
              setColor(out, ink);
            }
            if (Math.hypot(px - (tx + 0.055), py - (ty + 0.075)) < 0.022) {
              setColor(out, ink);
            }
          }
        }
      }

      // Accent footer tag
      if (
        px > gridX + 0.02 &&
        px < gridX + 0.34 &&
        py > gridY + gridH + 0.045 &&
        py < gridY + gridH + 0.07
      ) {
        setColor(out, u < 0.5 ? ink : accent);
      }
    };
  },

  columns(palette) {
    const paper = rgb(palette.paper);
    const ink = rgb(palette.ink);
    const accent = rgb(palette.accent);
    const cobalt = rgb(palette.cobalt);
    const soft = rgb(palette.soft);

    return ({ u, v, px, py, out }) => {
      mix(paper, soft, v * 0.55, out);
      // Vertical columns
      if (px < 0.2) {
        setColor(out, ink);
      } else if (px < 0.36) {
        setColor(out, cobalt);
      } else if (px < 0.47) {
        setColor(out, accent);
      } else if (px > 1.28 && px < 1.4) {
        setColor(out, accent);
      } else if (px > 1.4) {
        setColor(out, ink);
      }

      // Horizontal rules
      if (v > 0.78 && v < 0.795) {
        setColor(out, ink);
      }
      if (v > 0.84 && v < 0.848 && px < 0.9) {
        setColor(out, ink);
      }

      // Large acid circle with inner cutout
      const cx = 0.94;
      const cy = 0.44;
      const d = Math.hypot(px - cx, py - cy);
      if (d < 0.2) {
        setColor(out, u > 0.5 ? cobalt : accent);
      }
      if (d < 0.115) {
        setColor(out, ink);
      }
      if (d < 0.07) {
        setColor(out, rgb(palette.lime));
      }

      // Small corner square
      if (px > 1.16 && px < 1.24 && py > 0.1 && py < 0.18) {
        setColor(out, ink);
      }
    };
  },

  bands(palette) {
    const paper = rgb(palette.paper);
    const ink = rgb(palette.ink);
    const forest = rgb(palette.forest);
    const acid = rgb(palette.acid);
    const accent = rgb(palette.accent);

    return ({ px, py, out }) => {
      setColor(out, paper);
      // Wide diagonal bands
      const t = (px + py * 0.9) % 0.46;
      if (t < 0.16) {
        setColor(out, forest);
      } else if (t < 0.185) {
        setColor(out, ink);
      } else if (t > 0.36 && t < 0.385) {
        setColor(out, accent);
      }

      // Framed circle
      const cx = 1.0;
      const cy = 0.46;
      const d = Math.hypot(px - cx, py - cy);
      if (d < 0.23) {
        setColor(out, acid);
      }
      if (d < 0.165) {
        setColor(out, ink);
      }
      if (d < 0.125) {
        setColor(out, d < 0.07 ? forest : paper);
      }

      // Ledger ticks
      if (px > 0.18 && px < 0.62 && py > 0.12 && py < 0.16) {
        setColor(out, ink);
      }
      if (px > 0.18 && px < 0.36 && py > 0.2 && py < 0.225) {
        setColor(out, ink);
      }
    };
  },

  wave(palette) {
    const navy = rgb(palette.navy);
    const dusk = rgb(palette.dusk);
    const deep = rgb(palette.deep);
    const moon = rgb(palette.moon);
    const accent = rgb(palette.accent);

    return ({ u, v, px, py, out }) => {
      mix(navy, dusk, v * 1.25, out);

      // Moon with halo
      const moonD = Math.hypot(px - 1.12, py - 0.32);
      if (moonD < 0.22) {
        mix(out, moon, 0.16, out);
      }
      if (moonD < 0.13) {
        setColor(out, moon);
      }

      // Thin stars
      const starGridX = Math.floor(px / 0.13);
      const starGridY = Math.floor(py / 0.13);
      const starX = (starGridX + 0.5) * 0.13;
      const starY = (starGridY + 0.5) * 0.13;
      const starSeed = (starGridX * 37 + starGridY * 19) % 11;
      if (starSeed === 0 && py < 0.5 && Math.hypot(px - starX, py - starY) < 0.008) {
        setColor(out, moon);
      }

      const wave1 = 0.56 + 0.05 * Math.sin(u * 7.5 + 0.4) + 0.012 * Math.sin(u * 19);
      const wave2 = 0.69 + 0.04 * Math.sin(u * 6.2 + 2.1) + 0.01 * Math.sin(u * 17 + 1);
      const wave3 = 0.82 + 0.03 * Math.sin(u * 8.4 + 4);

      if (py > wave1) {
        setColor(out, deep);
      }
      if (py > wave2) {
        setColor(out, dusk);
      }
      if (py > wave3) {
        setColor(out, accent);
      }
    };
  },

  dune(palette) {
    const night = rgb(palette.night);
    const dusk = rgb(palette.dusk);
    const sun = rgb(palette.sun);
    const back = rgb(palette.back);
    const mid = rgb(palette.mid);
    const front = rgb(palette.front);

    return ({ u, v, px, py, out }) => {
      mix(night, dusk, v, out);

      const cx = 1.06;
      const cy = 0.34;
      const d = Math.hypot(px - cx, py - cy);
      if (d < 0.26) {
        mix(out, sun, 0.22, out);
      }
      if (d < 0.17) {
        setColor(out, sun);
      }

      const d1 = 0.62 + 0.05 * Math.sin(u * 2.6 + 0.5) + 0.02 * Math.sin(u * 6);
      const d2 = 0.75 + 0.045 * Math.sin(u * 3.4 + 2.2);
      const d3 = 0.87 + 0.03 * Math.sin(u * 4.1 + 3.6);

      if (py > d1) {
        setColor(out, back);
      }
      if (py > d2) {
        setColor(out, mid);
      }
      if (py > d3) {
        setColor(out, front);
      }
    };
  },

  halftone(palette) {
    const paper = rgb(palette.paper);
    const ink = rgb(palette.ink);
    const blue = rgb(palette.blue);
    const pink = rgb(palette.pink);

    return ({ px, py, out }) => {
      setColor(out, paper);
      const cell = 0.074;
      const col = Math.floor(px / cell);
      const row = Math.floor(py / cell);
      const cx = (col + 0.5) * cell;
      const cy = (row + 0.5) * cell;
      const wave = 0.5 + 0.5 * Math.sin(cx * 3.1 + cy * 4.3);
      const radius = 0.006 + 0.032 * wave;
      const d = Math.hypot(px - cx, py - cy);

      if (d < radius) {
        if (px < 0.52) {
          setColor(out, blue);
        } else if (px < 1.04) {
          setColor(out, pink);
        } else {
          setColor(out, ink);
        }
      }

      // Overlapping pink disc on the right for a riso misprint feel
      const disc = Math.hypot(px - 1.18, py - 0.3);
      if (disc < 0.19 && d < radius * 1.35) {
        mix(out, pink, 0.7, out);
      }
    };
  },

  arcs(palette) {
    const bg1 = rgb(palette.bg1);
    const bg2 = rgb(palette.bg2);
    const paper = rgb(palette.paper);
    const accent = rgb(palette.accent);
    const mid = rgb(palette.mid);
    const ink = rgb(palette.ink);

    return ({ v, px, py, out }) => {
      mix(bg1, bg2, v, out);
      const cx = 0.58;
      const cy = 0.56;
      const d = Math.hypot(px - cx, py - cy);

      if (d < 0.11) {
        setColor(out, accent);
      } else if (d < 0.42) {
        const colors = [paper, mid, accent, paper, ink, mid];
        const band = Math.floor((d - 0.11) / 0.058);
        setColor(out, colors[band % colors.length]);
      }

      // Floating lantern blocks
      if (px > 1.26 && px < 1.4 && py > 0.2 && py < 0.4) {
        setColor(out, accent);
      }
      if (px > 1.3 && px < 1.36 && py > 0.42 && py < 0.62) {
        setColor(out, paper);
      }
      if (px > 0.12 && px < 0.3 && py > 0.8 && py < 0.84) {
        setColor(out, paper);
      }
    };
  },

  specimen(palette) {
    const paper = rgb(palette.paper);
    const soft = rgb(palette.soft);
    const ink = rgb(palette.ink);
    const accent = rgb(palette.accent);
    const secondary = rgb(palette.secondary);

    return ({ u, v, px, py, out }) => {
      mix(paper, soft, v * 0.6, out);

      // Oversized tinted circle behind the glyphs
      const d = Math.hypot(px - 0.68, py - 0.5);
      if (d < 0.34) {
        mix(out, accent, 0.2, out);
      }

      // Baseline and measurement rules
      if (py > 0.8 && py < 0.812 && px > 0.16 && px < 1.44) {
        setColor(out, ink);
      }
      if (py > 0.7 && py < 0.706 && px > 0.16 && px < 0.42) {
        setColor(out, secondary);
      }
      if (px > 0.145 && px < 0.153 && py > 0.26 && py < 0.8) {
        setColor(out, ink);
      }

      // Large "A" and lower-case "a"
      if (glyphPixel(GLYPH_A, 0.24, 0.26, px, py)) {
        setColor(out, ink);
      }
      if (glyphPixel(GLYPH_LOWER_A, 0.84, 0.26, px, py)) {
        setColor(out, secondary);
      }

      // Accent color chip and small type-scale bars
      if (px > 1.3 && px < 1.42 && py > 0.16 && py < 0.28) {
        setColor(out, secondary);
      }
      if (px > 0.24 && px < 0.86 && py > 0.88 && py < 0.905) {
        setColor(out, accent);
      }
      if (px > 0.9 && px < 1.14 && py > 0.88 && py < 0.905) {
        setColor(out, ink);
      }

      // Small footer text-like ticks
      if (u > 0.56 && py > 0.93 && py < 0.94 && px < 1.3) {
        const tick = Math.floor(px / 0.022);
        if (tick % 3 !== 2) {
          setColor(out, ink);
        }
      }
    };
  },
};

function buildCover(motif, palette) {
  const paint = MOTIFS[motif](palette);
  return encodePng(COVER_WIDTH, COVER_HEIGHT, paint);
}

// ---------------------------------------------------------------------------
// Seed content
// ---------------------------------------------------------------------------

const CATEGORIES = [
  {
    slug: "website-templates",
    name: "Website Templates",
    description:
      "Responsive website templates and landing pages you can customize and launch fast.",
    sortOrder: 1,
  },
  {
    slug: "ui-kits",
    name: "UI Kits",
    description: "Interface kits, component libraries, and dashboard systems for product teams.",
    sortOrder: 2,
  },
  {
    slug: "source-code",
    name: "Source Code",
    description: "Starter codebases, admin templates, and scripts with clean, documented source.",
    sortOrder: 3,
  },
  {
    slug: "graphics",
    name: "Graphics",
    description: "Illustrations, icons, textures, fonts, and social media design assets.",
    sortOrder: 4,
  },
  {
    slug: "e-books",
    name: "E-books",
    description: "Practical guides and handbooks on design, code, and independent work.",
    sortOrder: 5,
  },
  {
    slug: "others",
    name: "Others",
    description: "Audio, spreadsheets, productivity systems, and everything else digital.",
    sortOrder: 6,
  },
];

const SELLERS = [
  {
    key: "maya",
    name: "Maya Chen",
    email: "maya@pixelmart.market",
    storeName: "Northlight Studio",
    slug: "northlight-studio",
    description:
      "A small independent design studio making calm, systematic interfaces and practical templates for product teams. Every file is documented, tokenized, and ready to ship.",
    joinedDaysAgo: 104,
  },
  {
    key: "jonas",
    name: "Jonas Berg",
    email: "jonas@pixelmart.market",
    storeName: "Fieldnote Type",
    slug: "fieldnote-type",
    description:
      "Editorial and interface typefaces drawn for long-form reading, crisp labels, and quietly confident brands. Specimens include licensing notes and language coverage.",
    joinedDaysAgo: 95,
  },
  {
    key: "priya",
    name: "Priya Nair",
    email: "priya@pixelmart.market",
    storeName: "Lumen & Grain",
    slug: "lumen-and-grain",
    description:
      "Color presets, scanned grain textures, and hand-cut icon sets for photographers and visual designers who like a little warmth in their work.",
    joinedDaysAgo: 88,
  },
  {
    key: "andre",
    name: "Andre Silva",
    email: "andre@pixelmart.market",
    storeName: "Soft Signal",
    slug: "soft-signal",
    description:
      "Ambient loops, warm field recordings, and focused sound tools for studios, films, and slow work. Everything is recorded, edited, and looped by hand.",
    joinedDaysAgo: 76,
  },
];

const BUYERS = [
  {
    key: "alex",
    name: "Alex Rivera",
    email: "buyer@pixelmart.market",
  },
  {
    key: "nadia",
    name: "Nadia Okafor",
    email: "nadia@pixelmart.market",
  },
  {
    key: "tom",
    name: "Tom Becker",
    email: "tom@pixelmart.market",
  },
  {
    key: "linh",
    name: "Linh Tran",
    email: "linh@pixelmart.market",
  },
  {
    key: "omar",
    name: "Omar Haddad",
    email: "omar@pixelmart.market",
  },
  {
    key: "tessa",
    name: "Tessa Morgan",
    email: "tessa@pixelmart.market",
  },
  {
    key: "ravi",
    name: "Ravi Menon",
    email: "ravi@pixelmart.market",
  },
];

const ADMIN_USER = {
  key: "admin",
  name: "Avery Stone",
  email: "admin@pixelmart.market",
};

const PRODUCTS = [
  {
    slug: "harbor-ui-kit",
    title: "Harbor UI Kit",
    seller: "maya",
    category: "ui-kits",
    priceMinor: 4800,
    licenseType: "commercial",
    featured: true,
    tags: ["ui kit", "react", "tailwind", "dashboard"],
    summary:
      "A calm, production-ready interface kit with 120 components, tokenized theming, and dashboard layouts that scale.",
    description:
      "Harbor is a complete interface kit for teams that want a quiet, legible product without starting from a blank canvas. Every component is built on a shared spacing and type scale, with light and dark themes driven by the same tokens.\n\nInside you will find navigation shells, data tables, filter bars, empty and loading states, settings forms, billing panels, and a set of dashboard layouts. The React source uses accessible primitives and Tailwind classes, and the Figma library mirrors every component one-to-one so design and build stay in sync.\n\nIncluded: 120 React components, Figma component library, token JSON for colors, spacing, radius, and type, dashboard page templates, and a 28-page implementation guide.\n\nThe guide covers theming, composition rules, accessibility notes, and a migration checklist for replacing one-off UI code.",
    motif: "grid",
    palette: {
      bg1: "#0e2f33",
      bg2: "#1d5a5b",
      card: "#f4efe4",
      ink: "#12211f",
      accent: "#d7ff3f",
      soft: "#9fc3b8",
    },
    imageAlt: "Harbor UI Kit preview: a modular interface panel with eight tinted component tiles.",
    createdDaysAgo: 68,
    reviewedDaysAgo: 66,
    files: [
      {
        name: "Harbor-UI-Kit-Guide.pdf",
        type: "pdf",
        title: "Harbor UI Kit - Implementation Guide",
        lines: [
          "Contents",
          "1. Token architecture and theme switching",
          "2. Layout shells and responsive navigation",
          "3. Data tables, filters, and empty states",
          "4. Forms, validation, and settings panels",
          "5. Dashboard compositions and billing views",
          "6. Accessibility checklist and migration notes",
          "",
          "This guide ships with the Harbor UI Kit source archive.",
        ],
      },
      {
        name: "harbor-ui-kit-v2.3.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Harbor UI Kit v2.3\nLicensed for commercial use by the purchasing buyer.\nSource: React + Tailwind CSS. Figma library linked in guide.\n",
          },
          {
            name: "tokens/harbor.tokens.json",
            data: JSON.stringify(
              {
                color: { ink: "#12211f", paper: "#f4efe4", accent: "#d7ff3f", teal: "#1d5a5b" },
                space: { xs: 4, sm: 8, md: 12, lg: 20, xl: 32 },
                radius: { control: 6, card: 10, chip: 999 },
              },
              null,
              2,
            ),
          },
          {
            name: "starter/AppShell.tsx.txt",
            data: "// Starter shell is delivered in the full source archive.\nexport {};\n",
          },
        ],
      },
    ],
  },
  {
    slug: "almanac-design-system",
    title: "Almanac Design System",
    seller: "maya",
    category: "ui-kits",
    priceMinor: 7900,
    licenseType: "extended",
    featured: true,
    tags: ["design system", "figma", "tokens", "documentation"],
    summary:
      "A complete multi-brand design system with token architecture, 80+ components, and editorial documentation.",
    description:
      "Almanac is a design system for organizations that ship more than one product or brand. It separates primitive, semantic, and component tokens so a single component library can express several identities without forking the code.\n\nThe package opens with a working token pipeline and a library of eighty components across foundations, inputs, navigation, feedback, and data display. Each component page includes anatomy, states, usage guidance, and accessibility notes written for designers and engineers to read together.\n\nThe Figma file contains variable collections, component sets, and example screens for a marketing site and an admin console so you can see the system carrying two very different surfaces.\n\nIncluded: token source files with light and dark themes, Figma source, component documentation, accessibility table, and a rollout playbook for introducing the system to an existing product.",
    motif: "columns",
    palette: {
      paper: "#efe6d4",
      soft: "#e0d2b8",
      ink: "#151515",
      accent: "#ff6b4a",
      cobalt: "#2f55f5",
      lime: "#cbff3d",
    },
    imageAlt:
      "Almanac Design System preview: bold vertical color columns and overlapping circles on warm paper.",
    createdDaysAgo: 62,
    reviewedDaysAgo: 60,
    files: [
      {
        name: "Almanac-System-Guide.pdf",
        type: "pdf",
        title: "Almanac Design System - Architecture Guide",
        lines: [
          "Tokens: primitive, semantic, and component layers",
          "Themes: how to express multiple brands with one library",
          "Components: foundations, inputs, navigation, feedback, data display",
          "Documentation: anatomy, states, usage, accessibility notes",
          "Rollout: audit, pilot surface, migration waves, and deprecation",
          "",
          "Read alongside the token source files in the archive.",
        ],
      },
      {
        name: "almanac-design-kit.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Almanac Design System\nExtended license: unlimited client and commercial projects by the purchasing buyer.\nUnpack tokens, Figma handoff notes, and documentation templates.\n",
          },
          {
            name: "tokens/almanac.primitives.json",
            data: JSON.stringify(
              {
                color: {
                  ink: "#151515",
                  paper: "#efe6d4",
                  coral: "#ff6b4a",
                  cobalt: "#2f55f5",
                  lime: "#cbff3d",
                },
                font: { display: "Instrument Serif", body: "Manrope", mono: "IBM Plex Mono" },
                radius: { control: 8, card: 14, chip: 999 },
              },
              null,
              2,
            ),
          },
          {
            name: "docs/rollout-checklist.md",
            data: "# Rollout checklist\n\n- [ ] Inventory one-off components\n- [ ] Pilot on one surface\n- [ ] Publish token release notes\n- [ ] Retire legacy styles\n",
          },
        ],
      },
    ],
  },
  {
    slug: "fieldnote-grotesk",
    title: "Fieldnote Grotesk",
    seller: "jonas",
    category: "graphics",
    priceMinor: 3600,
    licenseType: "commercial",
    featured: true,
    tags: ["typeface", "variable font", "grotesk", "editorial"],
    summary:
      "A subtly warm grotesk for interfaces and long reads, with seven weights, italics, and a variable file.",
    description:
      "Fieldnote Grotesk sits between a neo-grotesk and a humanist sans. Its slightly open apertures and generous lowercase keep paragraphs comfortable on screen, while tighter spacing in the display weights gives headlines a confident editorial voice.\n\nThe family ships in seven weights from Light to Black with matching italics, a variable font with weight and optical-size axes, and tabular figures for tables and pricing. Every style includes the Latin Extended character set with proper diacritics, arrows, and currency symbols.\n\nWeb fonts are provided as WOFF2 subsets and desktop fonts as OpenType files. A start-here license sheet explains what the commercial license covers for apps, websites, and printed client work.\n\nIncluded: 14 static OpenType fonts, two variable fonts, WOFF2 web files, specimen PDF, and a CSS starter stylesheet with fallback metrics.",
    motif: "specimen",
    palette: {
      paper: "#f1ede3",
      soft: "#e5dfd0",
      ink: "#181818",
      accent: "#cbff3d",
      secondary: "#2b50e8",
    },
    imageAlt:
      "Fieldnote Grotesk preview: a large letter A and lowercase a on a warm specimen sheet.",
    createdDaysAgo: 56,
    reviewedDaysAgo: 54,
    files: [
      {
        name: "Fieldnote-Grotesk-Specimen.pdf",
        type: "pdf",
        title: "Fieldnote Grotesk - Type Specimen",
        lines: [
          "A subtly warm grotesk for interfaces and long reads.",
          "Weights: Light, Regular, Medium, Semibold, Bold, Extrabold, Black",
          "Styles: Roman and Italic, plus variable font with optical size",
          "Character set: Latin Extended, tabular figures, arrows, currency",
          "Web: WOFF2 subsets with a metric-matched fallback stylesheet",
          "",
          "See the included license sheet for permitted uses.",
        ],
      },
      {
        name: "Fieldnote-Grotesk-Desktop.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Fieldnote Grotesk\nCommercial license for one buyer and up to five seats.\nThis demo archive lists the package contents.\n",
          },
          {
            name: "fonts/FieldnoteGrotesk-Variable.otf.txt",
            data: "Variable font placeholder - full binaries ship with the licensed release.\n",
          },
          {
            name: "web/fieldnote-grotesk.css",
            data: '@font-face {\n  font-family: "Fieldnote Grotesk";\n  src: url("./FieldnoteGrotesk-Variable.woff2") format("woff2");\n  font-weight: 300 900;\n  font-display: swap;\n}\n',
          },
        ],
      },
    ],
  },
  {
    slug: "margin-serif",
    title: "Margin Serif",
    seller: "jonas",
    category: "graphics",
    priceMinor: 4200,
    licenseType: "extended",
    featured: true,
    tags: ["typeface", "serif", "editorial", "print"],
    summary:
      "An editorial serif with sharp, high-contrast details, optical sizes, and generous language support.",
    description:
      "Margin Serif was drawn for long-form pages, book covers, and any layout that wants a little ink on the page. Its high-contrast strokes, sharp wedge serifs, and compact descenders hold up from small text settings to oversized pull quotes.\n\nThe family includes four optical sizes, each with Roman and Italic styles, so captions get sturdier hairlines while display settings become more dramatic. Small caps, oldstyle figures, ligatures, and case-sensitive punctuation are built in.\n\nThe extended license covers unlimited personal and client projects, including embedded use in products and printed editions. A companion specimen PDF shows recommended pairings and type scales.\n\nIncluded: optical-size family in OpenType and variable formats, WOFF2 web fonts, fallback CSS, specimen PDF, and a print checklist for covers and editorial spreads.",
    motif: "specimen",
    palette: {
      paper: "#f5efe2",
      soft: "#e8dcc8",
      ink: "#17130f",
      accent: "#ff6a4d",
      secondary: "#b23a2c",
    },
    imageAlt:
      "Margin Serif preview: oversized A and a letterforms with baseline rules on cream paper.",
    createdDaysAgo: 50,
    reviewedDaysAgo: 48,
    files: [
      {
        name: "Margin-Serif-Specimen.pdf",
        type: "pdf",
        title: "Margin Serif - Specimen and Usage Notes",
        lines: [
          "An editorial serif in four optical sizes.",
          "Styles: Roman and Italic from Caption to Display",
          "Features: small caps, oldstyle figures, ligatures, case punctuation",
          "Pairing: Margin Serif with neutral sans labels and mono captions",
          "Print: recommended sizes, tracking, and minimum rules for hairlines",
          "",
          "Extended license: unlimited client and commercial work by the buyer.",
        ],
      },
      {
        name: "Margin-Serif-Family.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Margin Serif Family\nExtended license: unlimited personal, client, and commercial projects.\nThis archive outlines package contents.\n",
          },
          {
            name: "fonts/README.txt",
            data: "Optical sizes: Caption, Text, Subhead, Display\nFormats: OTF, variable TTF, and WOFF2 subsets.\n",
          },
          {
            name: "web/margin-serif.css",
            data: '@font-face {\n  font-family: "Margin Serif";\n  src: url("./MarginSerif-Text.woff2") format("woff2");\n  font-weight: 400;\n  font-style: normal;\n  font-display: swap;\n}\n',
          },
        ],
      },
    ],
  },
  {
    slug: "golden-hour-lightroom-presets",
    title: "Golden Hour — Lightroom Preset Suite",
    seller: "priya",
    category: "graphics",
    priceMinor: 1900,
    licenseType: "personal",
    featured: true,
    tags: ["lightroom", "presets", "photography", "color grading"],
    summary:
      "Twelve warm, film-inspired Lightroom presets for portraits, travel, and golden-hour landscapes.",
    description:
      "Golden Hour is a set of twelve Lightroom presets built around the last hour of daylight. The tones lean warm without pushing skin orange: highlights roll off softly, shadows keep a trace of cool sky, and grain is tuned per preset rather than applied as an afterthought.\n\nEach preset ships in two variants: one for JPEG files for quick edits on a laptop, and one for RAW files with extra headroom in the highlights. The set covers portraits, backlit travel scenes, harsh desert light, muted interiors, and black-and-white conversions.\n\nThe archive includes install instructions for Lightroom Classic, Lightroom desktop, and Lightroom mobile, plus a reference sheet with before-and-after guidance for tuning intensity.\n\nIncluded: 24 XMP preset files (RAW and JPEG variants), installation guide PDF, reference contact sheet, and a mobile import guide.",
    motif: "dune",
    palette: {
      night: "#241130",
      dusk: "#7e3452",
      sun: "#ffc46b",
      back: "#c75b4a",
      mid: "#8d3a4c",
      front: "#3a1a39",
    },
    imageAlt:
      "Golden Hour preset preview: layered warm dunes beneath a low sun on a plum evening sky.",
    createdDaysAgo: 44,
    reviewedDaysAgo: 42,
    files: [
      {
        name: "Golden-Hour-Install-Guide.pdf",
        type: "pdf",
        title: "Golden Hour Preset Suite - Install Guide",
        lines: [
          "Works with Lightroom Classic, Lightroom desktop, and Lightroom mobile.",
          "1. Unzip the archive to a folder you can find again.",
          "2. Import the XMP files from the Presets panel.",
          "3. Start with RAW presets for raw files and JPEG presets for camera images.",
          "4. Adjust intensity with the Amount slider before fine-tuning exposure.",
          "",
          "Presets are licensed for personal projects by the purchasing buyer.",
        ],
      },
      {
        name: "golden-hour-presets.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Golden Hour Lightroom Preset Suite\n12 looks x 2 variants (RAW and JPEG) = 24 XMP presets.\nPersonal license: personal projects by the purchasing buyer.\n",
          },
          {
            name: "presets/golden-hour-list.txt",
            data: "01 First Light\n02 Low Sun\n03 Warm Dust\n04 Backlit Portrait\n05 Cool Shadows\n06 Film Ember\n07 Desert Dusk\n08 Soft Window\n09 Tidal Glow\n10 Orange Grove\n11 Quiet Mono\n12 Last Light\n",
          },
        ],
      },
    ],
  },
  {
    slug: "risograph-grain-textures",
    title: "Risograph Grain Textures",
    seller: "priya",
    category: "graphics",
    priceMinor: 2400,
    licenseType: "commercial",
    featured: true,
    tags: ["textures", "grain", "print", "photoshop"],
    summary:
      "Thirty-six scanned risograph and paper-grain textures for posters, packaging, and digital collage.",
    description:
      "These textures began as real risograph prints on uncoated stock, scanned at high resolution and cleaned gently to keep the organic ink spread and paper tooth intact. The set is organized into three families: ink grain, halftone screens, and paper fiber.\n\nEach texture is a 4000-pixel JPEG plus a transparent PNG overlay, so you can drop one over a flat color field or use it as a mask in any layer-based editor. The PDF index shows every sheet at a glance with suggested blend modes and opacity ranges.\n\nThe commercial license covers client work, merchandise, and printed editions for the purchasing buyer. Reselling the raw texture files is not permitted.\n\nIncluded: 36 high-resolution textures in JPEG and transparent PNG, an index PDF, and a quick-start sheet for blend modes and poster workflows.",
    motif: "halftone",
    palette: {
      paper: "#f3eddc",
      ink: "#161616",
      blue: "#1f4fd8",
      pink: "#ff5d8f",
    },
    imageAlt:
      "Risograph Grain Textures preview: a halftone dot gradient shifting from cobalt through pink to ink.",
    createdDaysAgo: 38,
    reviewedDaysAgo: 36,
    files: [
      {
        name: "Risograph-Textures-License.pdf",
        type: "pdf",
        title: "Risograph Grain Textures - License and Index",
        lines: [
          "Families: ink grain, halftone screens, paper fiber",
          "36 textures at 4000 px on the long edge, JPEG and transparent PNG",
          "Suggested use: overlay, soft light, multiply at 15-45 percent opacity",
          "Commercial license: client work, merchandise, and printed editions",
          "Not permitted: reselling or redistributing the raw texture files",
          "",
          "A full-resolution index is included in the archive.",
        ],
      },
      {
        name: "risograph-grain-textures.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Risograph Grain Textures\n36 scanned textures\nInk grain (12), Halftone screens (12), Paper fiber (12)\nCommercial license: yes. Redistribution of raw files: no.\n",
          },
          {
            name: "index/texture-list.txt",
            data: "ink-grain-01.jpg ... ink-grain-12.jpg\nhalftone-01.jpg ... halftone-12.jpg\npaper-fiber-01.jpg ... paper-fiber-12.jpg\n",
          },
        ],
      },
    ],
  },
  {
    slug: "paper-lantern-icon-set",
    title: "Paper Lantern Icon Set",
    seller: "priya",
    category: "graphics",
    priceMinor: 2800,
    licenseType: "commercial",
    featured: false,
    tags: ["icons", "svg", "interface", "icon set"],
    summary:
      "240 hand-cut SVG icons with consistent 1.75px strokes, a matching sprite sheet, and editable sources.",
    description:
      "Paper Lantern is a 240-icon set for interfaces that want a softer edge than the usual geometric packs. Every icon is drawn on a 24-pixel grid with rounded terminals, a consistent 1.75-pixel stroke, and enough optical correction to feel balanced at 16 pixels as well as 48.\n\nThe pack covers navigation, commerce, files, communication, media, weather, and editing, with each icon in outline and filled variants. SVGs are optimized and inheritable by current color, and a sprite sheet is included for projects that prefer one request.\n\nThe editable source file uses components and named layers so you can add icons that match the set. The PDF guide explains grid rules, corner radii, and how to request or draw new additions.\n\nIncluded: 240 icons in outline and filled styles, optimized SVGs, an SVG sprite sheet, an editable source file, and the usage guide PDF.",
    motif: "arcs",
    palette: {
      bg1: "#0e2420",
      bg2: "#1c4a3f",
      paper: "#f6efdf",
      accent: "#ff7350",
      mid: "#a7e8c7",
      ink: "#12211d",
    },
    imageAlt:
      "Paper Lantern Icon Set preview: concentric rounded rings in paper, mint, and coral on deep green.",
    createdDaysAgo: 31,
    reviewedDaysAgo: 29,
    files: [
      {
        name: "Paper-Lantern-Icon-Guide.pdf",
        type: "pdf",
        title: "Paper Lantern Icon Set - Usage Guide",
        lines: [
          "240 icons on a 24 px grid with a 1.75 px stroke.",
          "Styles: outline and filled. Formats: optimized SVG and sprite sheet.",
          "Color: icons inherit currentColor for easy theming.",
          "Drawing new icons: match the stroke, 2 px corner radii, and optical padding.",
          "License: commercial use in client and commercial products.",
          "",
          "Editable source components are included in the archive.",
        ],
      },
      {
        name: "paper-lantern-icons.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Paper Lantern Icon Set\n240 icons, outline and filled\nOptimized SVGs + sprite.svg\nCommercial license for the purchasing buyer.\n",
          },
          {
            name: "icons/README.txt",
            data: "Folders: navigation/, commerce/, files/, communication/, media/, weather/, editing/\nEach icon is named by category and action, for example commerce-cart-outline.svg.\n",
          },
          {
            name: "sprite.svg.txt",
            data: '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="placeholder" viewBox="0 0 24 24"></symbol></svg>\n',
          },
        ],
      },
    ],
  },
  {
    slug: "quiet-hours-ambient-loops",
    title: "Quiet Hours — Ambient Loops",
    seller: "andre",
    category: "others",
    priceMinor: 3200,
    licenseType: "extended",
    featured: false,
    tags: ["ambient", "loops", "sound design", "wav"],
    summary:
      "Twenty-four seamless ambient loops and drones for film, games, and focused studio sessions.",
    description:
      "Quiet Hours is a library of twenty-four ambient beds recorded late at night in a small studio: soft synthesizer pads, room tone, distant rain, tape hiss, and slow-moving drones. Every loop is built to be seamless, with clean loop points and no sudden transients.\n\nThe loops are grouped into three moods: Night Room, Open Window, and Slow Current. Each group works as a small kit, so you can stack a drone with room tone and a rhythmic texture without clashes. Files are 48 kHz 24-bit WAV, with a 16-bit alternative set for lighter projects.\n\nThe extended license covers personal, client, and commercial work, including film, games, podcasts, and installations. The loops may be embedded in productions but not redistributed as a standalone sample library.\n\nIncluded: 24 seamless WAV loops at 48 kHz (24-bit and 16-bit), a loop-point guide PDF, and a metadata sheet with tempo, key, and mood tags.",
    motif: "wave",
    palette: {
      navy: "#0b1730",
      dusk: "#2a4573",
      deep: "#16284a",
      moon: "#f2e6c9",
      accent: "#f2a37f",
    },
    imageAlt:
      "Quiet Hours ambient loops preview: a pale moon over layered blue waves with a coral foreground crest.",
    createdDaysAgo: 25,
    reviewedDaysAgo: 23,
    files: [
      {
        name: "Quiet-Hours-Notes.pdf",
        type: "pdf",
        title: "Quiet Hours - Ambient Loops Notes",
        lines: [
          "24 seamless loops grouped into Night Room, Open Window, and Slow Current.",
          "Formats: 48 kHz 24-bit WAV and 16-bit WAV alternatives.",
          "Looping: all files are cut to exact bar lengths for DAW and game-engine loops.",
          "Extended license: film, games, podcasts, installations, and client work.",
          "Not permitted: redistributing the loops as a standalone sample library.",
          "",
          "See the metadata sheet in the archive for tempo, key, and mood.",
        ],
      },
      {
        name: "quiet-hours-ambient-wav.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Quiet Hours - Ambient Loops\n24 seamless loops, 48 kHz WAV (24-bit and 16-bit).\nGroups: Night Room, Open Window, Slow Current.\nExtended license: film, games, podcasts, installations, and client work.\n",
          },
          {
            name: "metadata/loops.csv",
            data: "file,group,tempo_bpm,key,mood\nnight-room-01.wav,Night Room,60,C minor,calm\nopen-window-04.wav,Open Window,72,A minor,airy\nslow-current-08.wav,Slow Current,54,D minor,deep\n",
          },
        ],
      },
    ],
  },
  {
    slug: "studio-ledger-freelancers",
    title: "Studio Ledger for Freelancers",
    seller: "maya",
    category: "others",
    priceMinor: 2900,
    licenseType: "commercial",
    featured: false,
    tags: ["finance", "freelance", "spreadsheet", "template"],
    summary:
      "A clear-eyed income and tax planner for freelancers, with monthly ledgers, invoices, and a year dashboard.",
    description:
      "Studio Ledger is a spreadsheet system for independent designers, developers, and writers who want to see where their money is going without buying accounting software. It tracks income, expenses, taxes set aside, and unpaid invoices in one place.\n\nThe workbook opens on a yearly dashboard that pulls totals from twelve monthly sheets. Each month includes a categorized expense log, an income register with client and project columns, a tax set-aside calculator, and an invoice tracker. Formulas are plain and documented, so you can adapt categories or tax rates to your situation.\n\nThe commercial license covers use in your own freelance practice and in work you do for clients. The guide walks through setup, a monthly fifteen-minute review ritual, and how to reconcile the ledger with a bank statement.\n\nIncluded: an Excel workbook, an equivalent Google Sheets import guide, a 20-page PDF handbook, and a sample month filled with realistic example figures.",
    motif: "bands",
    palette: {
      paper: "#f4eddc",
      ink: "#161616",
      forest: "#1e4d3a",
      acid: "#d8f36a",
      accent: "#ff6b4a",
    },
    imageAlt:
      "Studio Ledger preview: deep green diagonal bands with an acid yellow disc and coral rule on paper.",
    createdDaysAgo: 19,
    reviewedDaysAgo: 17,
    files: [
      {
        name: "Studio-Ledger-Guide.pdf",
        type: "pdf",
        title: "Studio Ledger - Freelance Finance Handbook",
        lines: [
          "Setup: opening the workbook and naming your tax year",
          "Monthly review: a fifteen-minute routine for income and expenses",
          "Taxes: setting aside a percentage and adjusting it quarterly",
          "Invoices: tracking sent, paid, and overdue work",
          "Reconciliation: matching the ledger with your bank statement",
          "",
          "Included in the archive: spreadsheet template, sample month, and import notes.",
        ],
      },
      {
        name: "studio-ledger-template.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Studio Ledger for Freelancers\nWorkbook: Studio-Ledger-2026.xlsx\nAlso included: Google Sheets import guide and a sample month.\nCommercial license: use in your practice and client work.\n",
          },
          {
            name: "sample-month.csv",
            data: "date,type,category,client_or_vendor,amount,status\n2026-11-03,income,Design retainer,Harbor Co,2400.00,paid\n2026-11-07,expense,Software,Font foundry,120.00,paid\n2026-11-18,income,Landing page,Northwind,1800.00,unpaid\n",
          },
        ],
      },
    ],
  },
  {
    slug: "softgrid-portfolio-template",
    title: "Softgrid Portfolio Template",
    seller: "maya",
    category: "website-templates",
    priceMinor: 3400,
    licenseType: "commercial",
    featured: false,
    tags: ["portfolio", "template", "figma", "case study"],
    summary:
      "A modular portfolio template for designers and studios, with case-study pages, grids, and a style guide.",
    description:
      "Softgrid is a portfolio template for designers who want their work to feel considered without building a site from scratch. It includes twelve responsive page layouts, a modular case-study structure, and a soft twelve-column grid that adapts cleanly from desktop to mobile.\n\nThe template is organized around reusable sections: project hero, process gallery, gallery grids, testimonial rows, about page, and a contact page. Type styles, colors, and spacing live in variables so you can shift the whole portfolio to your own palette in minutes.\n\nThe package ships with Figma source files and a style guide PDF covering typography, grid rules, image treatment, and a short checklist for preparing case studies before you publish.\n\nIncluded: Figma source, twelve page layouts, a case-study framework, style guide PDF, and an image-export checklist.",
    motif: "grid",
    palette: {
      bg1: "#d9d7cf",
      bg2: "#f0eee7",
      card: "#fbfaf6",
      ink: "#16171c",
      accent: "#ff6b4a",
      soft: "#9aa3b8",
    },
    imageAlt:
      "Softgrid Portfolio Template preview: a light modular panel with tinted tiles on mist-grey paper.",
    status: "pending_review",
    createdDaysAgo: 4,
    submittedDaysAgo: 2,
    reviewedDaysAgo: null,
    files: [
      {
        name: "Softgrid-Portfolio-Guide.pdf",
        type: "pdf",
        title: "Softgrid Portfolio Template - Style Guide",
        lines: [
          "A modular portfolio template for designers and small studios.",
          "Pages: home, work index, case study, about, contact, and utility pages",
          "Grid: twelve columns with fluid gutters and a soft breakpoint scale",
          "Variables: color, type, spacing, radius, and shadow collections",
          "Process: preparing case studies before you publish",
          "",
          "Figma source is included in the archive.",
        ],
      },
      {
        name: "softgrid-portfolio-template.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Softgrid Portfolio Template\nFigma source + style guide\nCommercial license for the purchasing buyer.\n",
          },
          {
            name: "src/theme.json",
            data: JSON.stringify(
              {
                color: { ink: "#16171c", paper: "#fbfaf6", accent: "#ff6b4a", mist: "#9aa3b8" },
                grid: { columns: 12, gutter: 24 },
              },
              null,
              2,
            ),
          },
        ],
      },
    ],
  },
  {
    slug: "modern-dashboard-ui",
    title: "Modern Dashboard UI",
    seller: "maya",
    category: "ui-kits",
    priceMinor: 1900,
    licenseType: "commercial",
    featured: true,
    tags: ["dashboard", "ui kit", "react", "tailwind", "analytics"],
    summary:
      "A crisp analytics dashboard UI kit with 48 screens, dark and light themes, and production-ready React components.",
    description:
      "Modern Dashboard UI is a focused kit for analytics products, admin panels, and internal tools that need to look polished on day one. It covers the screens most SaaS dashboards actually ship: overview metrics, revenue reports, customer lists, billing settings, team management, and an activity feed.\n\nEvery screen is assembled from a small set of documented components with consistent spacing, type, and color tokens. The React source uses accessible primitives and Tailwind classes, and a matching Figma file mirrors each component so design and build stay aligned.\n\nDark and light themes are driven by the same semantic tokens, and chart placeholders share a common visual language so numbers stay the hero.\n\nIncluded: 48 responsive screens, 60+ React components, Figma source with variables, dashboard design tokens, and an implementation guide PDF.",
    motif: "grid",
    palette: {
      bg1: "#101a3a",
      bg2: "#1d3a7a",
      card: "#f5f7ff",
      ink: "#0d1330",
      accent: "#6cf0c2",
      soft: "#8ea3d8",
    },
    imageAlt:
      "Modern Dashboard UI preview: a modular analytics panel with tinted cards and chart tiles.",
    features: [
      "48 responsive screens",
      "Light & dark themes",
      "Reusable chart components",
      "Figma source included",
    ],
    createdDaysAgo: 36,
    reviewedDaysAgo: 34,
    files: [
      {
        name: "Modern-Dashboard-UI-Guide.pdf",
        type: "pdf",
        title: "Modern Dashboard UI - Component Guide",
        lines: [
          "Screens: overview, revenue, customers, billing, team, activity",
          "Components: cards, tables, filters, charts, drawers, command menu",
          "Theming: semantic tokens for light and dark surfaces",
          "Source: React + Tailwind with accessible primitives",
          "Included: 48 screens, Figma variables, and chart placeholders",
          "",
          "Start with the tokens file before editing component styles.",
        ],
      },
      {
        name: "modern-dashboard-ui.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Modern Dashboard UI\n48 responsive screens, 60+ React components.\nCommercial license for the purchasing buyer.\nFigma source is linked in the component guide.\n",
          },
          {
            name: "tokens/dashboard.tokens.json",
            data: JSON.stringify(
              {
                color: {
                  ink: "#0d1330",
                  surface: "#f5f7ff",
                  accent: "#6cf0c2",
                  indigo: "#1d3a7a",
                },
                radius: { control: 8, card: 14, chip: 999 },
                space: { xs: 4, sm: 8, md: 12, lg: 20, xl: 32 },
              },
              null,
              2,
            ),
          },
          {
            name: "components/README.txt",
            data: "Folders: charts/, tables/, forms/, navigation/, feedback/\nEach component lists its props and accessibility notes in the guide.\n",
          },
        ],
      },
    ],
  },
  {
    slug: "portfolio-template",
    title: "Portfolio Template",
    seller: "maya",
    category: "website-templates",
    priceMinor: 1700,
    licenseType: "commercial",
    featured: true,
    tags: ["portfolio", "template", "responsive", "landing page", "html"],
    summary:
      "A minimal portfolio website template with project case studies, a contact form, and fully responsive layouts.",
    description:
      "Portfolio Template is a quiet, confident website for designers, developers, and small studios who want their work to speak first. It pairs an editorial grid with generous whitespace and a warm accent so project imagery stays the center of attention.\n\nThe template includes a home page, a filterable work index, two case-study layouts, an about page, and a contact page with a validated form. Sections are built from reusable blocks and CSS variables, so changing colors, type, or spacing updates the whole site at once.\n\nLayouts are tested from small phones to wide desktops, with reduced-motion support and semantic landmarks throughout.\n\nIncluded: 8 responsive pages, reusable section blocks, case-study layouts, a contact form, theme variables, and a setup and customization guide PDF.",
    motif: "columns",
    palette: {
      paper: "#f6f1e7",
      soft: "#e6dccb",
      ink: "#141414",
      accent: "#ff5a3c",
      cobalt: "#2b55f0",
      lime: "#c9f24a",
    },
    imageAlt:
      "Portfolio Template preview: bold vertical color columns and overlapping circles on warm paper.",
    features: [
      "Fully Responsive",
      "Case study layouts",
      "Contact form included",
      "Easy to Customize",
    ],
    createdDaysAgo: 34,
    reviewedDaysAgo: 32,
    files: [
      {
        name: "Portfolio-Template-Guide.pdf",
        type: "pdf",
        title: "Portfolio Template - Setup and Customization Guide",
        lines: [
          "Pages: home, work index, case study A, case study B, about, contact",
          "Sections: hero, selected work, process, testimonial, call to action",
          "Theme: edit CSS variables for color, type scale, and spacing",
          "Contact: validated form markup ready to connect to your endpoint",
          "Accessibility: landmarks, focus states, reduced-motion support",
          "",
          "Deploy the static build to any host after editing content files.",
        ],
      },
      {
        name: "portfolio-template.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Portfolio Template\n8 responsive pages with reusable section blocks.\nCommercial license for the purchasing buyer.\n",
          },
          {
            name: "src/theme.json",
            data: JSON.stringify(
              {
                color: { ink: "#141414", paper: "#f6f1e7", accent: "#ff5a3c", cobalt: "#2b55f0" },
                grid: { columns: 12, gutter: 24 },
                motion: { respectReducedMotion: true },
              },
              null,
              2,
            ),
          },
          {
            name: "pages/README.txt",
            data: "Pages: index, work, case-study-a, case-study-b, about, contact\nEdit content data files to add projects without touching layout.\n",
          },
        ],
      },
    ],
  },
  {
    slug: "react-admin-template",
    title: "React Admin Template",
    seller: "maya",
    category: "source-code",
    priceMinor: 3500,
    licenseType: "extended",
    featured: true,
    tags: ["react", "admin", "dashboard", "typescript", "source code"],
    summary:
      "A production-ready React admin template with auth, tables, charts, role-based routing, and clean TypeScript source.",
    description:
      "React Admin Template is a complete starting point for internal dashboards and back-office tools. It ships with a typed API client, an authentication flow with protected routes, role-based navigation, and data table patterns for sorting, filtering, and pagination.\n\nThe codebase is organized by feature rather than file type, so each module keeps its components, hooks, and API calls together. Forms include validation, loading and error states, and optimistic updates. Charts are wrapped in responsive containers with accessible summaries.\n\nConfiguration is handled through environment variables with documented defaults, and the build targets modern browsers with code splitting out of the box.\n\nThe extended license covers unlimited client and commercial applications built by the purchasing buyer. Included: full TypeScript source, setup guide PDF, sample mock API, and architecture notes.",
    motif: "bands",
    palette: {
      paper: "#eef2ff",
      ink: "#0f172a",
      forest: "#1e2a78",
      acid: "#b8f23d",
      accent: "#ff6b4a",
    },
    imageAlt:
      "React Admin Template preview: deep indigo diagonal bands with an acid disc and coral rule.",
    features: [
      "Role-based routing",
      "TypeScript source included",
      "Auth and tables included",
      "Vite and Tailwind setup",
    ],
    createdDaysAgo: 30,
    reviewedDaysAgo: 28,
    files: [
      {
        name: "React-Admin-Template-Guide.pdf",
        type: "pdf",
        title: "React Admin Template - Architecture and Setup",
        lines: [
          "Stack: React, TypeScript, Vite, Tailwind CSS",
          "Features: auth flow, protected routes, role-based navigation",
          "Data: typed API client, query hooks, table sorting and filters",
          "Forms: validation, loading and error states, optimistic updates",
          "Structure: feature folders with colocated components, hooks, and API",
          "",
          "Extended license: unlimited client and commercial applications.",
        ],
      },
      {
        name: "react-admin-template.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "React Admin Template\nTypeScript source with auth, tables, charts, and role-based routing.\nExtended license for the purchasing buyer.\n",
          },
          {
            name: "src/features/README.txt",
            data: "features/\n  auth/\n  dashboard/\n  users/\n  settings/\nEach feature keeps its components, hooks, and API calls together.\n",
          },
          {
            name: "docs/architecture.md",
            data: "# Architecture notes\n\n- Feature-first folders\n- Typed API client in src/lib/api.ts\n- Route guards read the session from the auth provider\n- Environment variables documented in .env.example\n",
          },
        ],
      },
    ],
  },
  {
    slug: "social-media-kit",
    title: "Social Media Kit",
    seller: "priya",
    category: "graphics",
    priceMinor: 1200,
    licenseType: "commercial",
    featured: false,
    tags: ["social media", "instagram", "templates", "graphics", "marketing"],
    summary:
      "120 editable social media templates for posts, stories, and carousels, sized for every major platform.",
    description:
      "Social Media Kit gives founders, freelancers, and small marketing teams a month of polished posts without opening a blank canvas. The set includes announcement cards, quote posts, carousels, story frames, and before-and-after layouts in a cohesive editorial style.\n\nEvery template is provided in three square, portrait, and landscape sizes for feed posts, stories, and carousels. Colors and type are controlled by shared styles, so swapping in your brand palette takes a few clicks rather than editing each artboard.\n\nThe kit is built for Figma and includes matching Canva links for teammates who prefer a browser editor.\n\nIncluded: 120 editable templates across 30 layouts, brand style sheet, export checklist, icon accents, and a short usage guide PDF.",
    motif: "halftone",
    palette: {
      paper: "#fff4e8",
      ink: "#171223",
      blue: "#2f5bff",
      pink: "#ff5d8f",
    },
    imageAlt:
      "Social Media Kit preview: a halftone dot gradient shifting from cobalt through pink to ink.",
    features: [
      "120 editable templates",
      "Post, story & carousel sizes",
      "Figma files and Canva links",
      "Commercial license",
    ],
    createdDaysAgo: 24,
    reviewedDaysAgo: 22,
    files: [
      {
        name: "Social-Media-Kit-Guide.pdf",
        type: "pdf",
        title: "Social Media Kit - Layout and Export Guide",
        lines: [
          "Templates: 30 layouts x 4 size variants = 120 editable files",
          "Sizes: 1080 x 1080 feed, 1080 x 1350 portrait, 1080 x 1920 story",
          "Editing: change brand styles once to update every artboard",
          "Export: PNG for feed, PDF for carousels, compressed JPG for stories",
          "Commercial license: client and brand accounts for the buyer",
          "",
          "Canva links are listed in the archive README.",
        ],
      },
      {
        name: "social-media-kit.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Social Media Kit\n120 editable templates across 30 layouts.\nFormats: Figma source and Canva links.\nCommercial license for the purchasing buyer.\n",
          },
          {
            name: "templates/sizes.txt",
            data: "feed-square 1080x1080\nfeed-portrait 1080x1350\nstory 1080x1920\ncarousel-slide 1080x1080\n",
          },
          {
            name: "brand/style-sheet.json",
            data: JSON.stringify(
              {
                color: { ink: "#171223", paper: "#fff4e8", blue: "#2f5bff", pink: "#ff5d8f" },
                fonts: { display: "Manrope ExtraBold", body: "Inter" },
              },
              null,
              2,
            ),
          },
        ],
      },
    ],
  },
  {
    slug: "code-editor-theme",
    title: "Code Editor Theme",
    seller: "jonas",
    category: "source-code",
    priceMinor: 1400,
    licenseType: "personal",
    featured: false,
    tags: ["theme", "code editor", "vs code", "syntax", "dark mode"],
    summary:
      "A calm, high-contrast code editor color theme with dark and light variants built for long coding sessions.",
    description:
      "Code Editor Theme is a carefully tuned color scheme for people who read more code than they write. The dark variant uses a deep indigo background with warm amber keywords and soft mint functions, keeping contrast comfortable without the glow of neon palettes.\n\nThe light variant keeps the same semantic color logic on a warm paper surface, so switching between them feels consistent. Syntax colors are limited to a small set of hues and assigned by meaning: types, functions, strings, comments, and errors each keep a stable color across languages.\n\nBoth variants are provided as a standard editor theme JSON, a terminal palette, and plain hex tokens for porting to other editors and tools.\n\nIncluded: dark and light theme files, terminal palette, design tokens, and a short install and customization guide PDF.",
    motif: "wave",
    palette: {
      navy: "#0b1020",
      dusk: "#27335c",
      deep: "#151d3b",
      moon: "#f6edd8",
      accent: "#ffb454",
    },
    imageAlt:
      "Code Editor Theme preview: a pale moon over layered indigo waves with a warm amber crest.",
    features: [
      "Dark & light variants",
      "Balanced contrast palette",
      "Semantic syntax colors",
      "Install guide included",
    ],
    createdDaysAgo: 21,
    reviewedDaysAgo: 19,
    files: [
      {
        name: "Code-Editor-Theme-Guide.pdf",
        type: "pdf",
        title: "Code Editor Theme - Install and Customization Guide",
        lines: [
          "Variants: calm dark and warm light, sharing one semantic palette",
          "Install: import the JSON theme file from the editor preferences",
          "Palette: amber keywords, mint functions, coral errors, slate comments",
          "Porting: use tokens.json to map colors into other editors",
          "License: personal use by the purchasing buyer",
          "",
          "Contrast ratios exceed 4.5:1 for all syntax categories on their backgrounds.",
        ],
      },
      {
        name: "code-editor-theme.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Code Editor Theme\nDark and light variants with a shared semantic palette.\nPersonal license for the purchasing buyer.\n",
          },
          {
            name: "themes/calm-dark.json",
            data: JSON.stringify(
              {
                name: "PixelMart Calm Dark",
                type: "dark",
                colors: {
                  background: "#0b1020",
                  foreground: "#f6edd8",
                  keyword: "#ffb454",
                  function: "#7ee0c0",
                  string: "#f2a37f",
                  comment: "#7d89b0",
                  error: "#ff6b6b",
                },
              },
              null,
              2,
            ),
          },
          {
            name: "themes/calm-light.json",
            data: JSON.stringify(
              {
                name: "PixelMart Calm Light",
                type: "light",
                colors: {
                  background: "#f6edd8",
                  foreground: "#151d3b",
                  keyword: "#a34e00",
                  function: "#0f6b62",
                  string: "#9b3d2e",
                  comment: "#5d6888",
                  error: "#b42318",
                },
              },
              null,
              2,
            ),
          },
        ],
      },
    ],
  },
  {
    slug: "3d-illustration-pack",
    title: "3D Illustration Pack",
    seller: "priya",
    category: "graphics",
    priceMinor: 2300,
    licenseType: "commercial",
    featured: false,
    tags: ["3d", "illustration", "renders", "icons", "pack"],
    summary:
      "60 soft-shaded 3D illustrations in PNG and editable Blender scenes for landing pages and product interfaces.",
    description:
      "3D Illustration Pack is a set of sixty soft-shaded renders covering the scenes product pages reach for most: onboarding, analytics, security, payments, messaging, and teamwork. The shapes are simple and rounded, with matte materials and gentle studio lighting that sits well on both light and dark surfaces.\n\nEach illustration ships as a transparent PNG at 2000 pixels, a web-optimized WebP, and a 512-pixel thumbnail. Editable Blender scenes are included for every render along with a shared material and lighting rig, so you can recolor or rearrange props to fit your brand.\n\nThe renders come in two lighting moods, warm and cool, and are framed with consistent padding for easy alignment.\n\nIncluded: 60 illustrations in PNG and WebP, 60 editable Blender scenes, shared lighting rig, palette guide, and a usage guide PDF.",
    motif: "arcs",
    palette: {
      bg1: "#2a1240",
      bg2: "#5a2b7a",
      paper: "#fff2df",
      accent: "#ff8a5b",
      mid: "#ffd166",
      ink: "#1d0f2e",
    },
    imageAlt:
      "3D Illustration Pack preview: concentric rounded rings in paper, gold, and coral on deep plum.",
    features: [
      "60 rendered illustrations",
      "Transparent PNG exports",
      "Editable Blender scenes",
      "Warm & cool lighting moods",
    ],
    createdDaysAgo: 18,
    reviewedDaysAgo: 16,
    files: [
      {
        name: "3D-Illustration-Pack-Guide.pdf",
        type: "pdf",
        title: "3D Illustration Pack - Usage and Palette Guide",
        lines: [
          "Renders: 60 illustrations across onboarding, analytics, security, payments, teamwork",
          "Formats: transparent PNG at 2000 px, WebP, and 512 px thumbnails",
          "Source: editable Blender scenes with a shared material and light rig",
          "Moods: warm and cool lighting variants for every illustration",
          "Commercial license: client work, products, and marketing for the buyer",
          "",
          "Keep the shared rig intact when editing scenes to preserve the look.",
        ],
      },
      {
        name: "3d-illustration-pack.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "3D Illustration Pack\n60 renders in PNG and WebP, plus editable Blender scenes.\nCommercial license for the purchasing buyer.\n",
          },
          {
            name: "renders/list.txt",
            data: "01-onboarding.png\n02-analytics.png\n03-security.png\n04-payments.png\n05-teamwork.png\n... 60 files total\n",
          },
          {
            name: "blender/lighting-rig.json",
            data: JSON.stringify(
              {
                keyLight: { temperature: 5200, intensity: 1.4 },
                fillLight: { temperature: 4200, intensity: 0.5 },
                materials: { finish: "matte", roughness: 0.7 },
              },
              null,
              2,
            ),
          },
        ],
      },
    ],
  },
  {
    slug: "modern-website-template",
    title: "Modern Website Template",
    seller: "maya",
    category: "website-templates",
    priceMinor: 1800,
    compareAtPriceMinor: 2500,
    licenseType: "commercial",
    featured: true,
    tags: ["responsive", "modern", "clean"],
    summary:
      "A clean, modern website template with responsive layouts, reusable sections, and easy customization.",
    description:
      "Modern Website Template is a polished marketing site you can launch and adapt in an afternoon. It includes a conversion-focused home page, feature grids, pricing, testimonials, FAQ, about, and contact pages, all built from one shared set of components and tokens.\n\nThe layout is fully responsive and tested from small phones to ultrawide monitors. Colors, typography, spacing, and radius live in CSS variables, with light and dark themes wired to the same semantic tokens so a rebrand is a handful of edits rather than a rewrite.\n\nEvery section is documented with guidance on spacing, image ratios, and copy length, and the included Figma source mirrors the coded components one-to-one.\n\nIncluded: 12 responsive pages, reusable section blocks, light and dark themes, Figma source, theme tokens, and a customization guide PDF.",
    motif: "grid",
    palette: {
      bg1: "#e4ebf6",
      bg2: "#f8fafd",
      card: "#ffffff",
      ink: "#101828",
      accent: "#ff5a36",
      soft: "#9fb4d8",
    },
    imageAlt:
      "Modern Website Template preview: a light modular page panel with crisp content tiles and an accent button.",
    features: ["Fully Responsive", "Easy to Customize", "Clean & Modern Design"],
    createdDaysAgo: 15,
    reviewedDaysAgo: 13,
    files: [
      {
        name: "Modern-Website-Template-Guide.pdf",
        type: "pdf",
        title: "Modern Website Template - Customization Guide",
        lines: [
          "Pages: home, features, pricing, customers, about, contact, and legal",
          "Sections: hero, logo cloud, feature grid, metrics, testimonials, FAQ",
          "Theme: edit CSS variables for color, type, radius, and spacing",
          "Responsive: fluid type and grid from 360 px phones to wide desktops",
          "Figma: source file mirrors coded components one-to-one",
          "",
          "Commercial license for the purchasing buyer.",
        ],
      },
      {
        name: "modern-website-template.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Modern Website Template\n12 responsive pages built from reusable sections.\nLight and dark themes driven by semantic tokens.\nCommercial license for the purchasing buyer.\n",
          },
          {
            name: "tokens/theme.json",
            data: JSON.stringify(
              {
                color: {
                  ink: "#101828",
                  surface: "#ffffff",
                  paper: "#e4ebf6",
                  accent: "#ff5a36",
                },
                radius: { control: 10, card: 18, chip: 999 },
                space: { xs: 4, sm: 8, md: 16, lg: 24, xl: 40, xxl: 64 },
              },
              null,
              2,
            ),
          },
          {
            name: "sections/README.txt",
            data: "Sections: hero, logo cloud, feature grid, metrics, pricing, testimonials, FAQ, call to action\nEach section is documented with spacing and image ratio notes in the guide.\n",
          },
        ],
      },
    ],
  },
  {
    slug: "design-systems-field-guide",
    title: "Design Systems Field Guide",
    seller: "maya",
    category: "e-books",
    priceMinor: 1600,
    licenseType: "personal",
    featured: false,
    tags: ["e-book", "design systems", "guide", "tokens", "documentation"],
    summary:
      "A practical e-book on building design systems that teams actually adopt, with checklists and worksheets.",
    description:
      "Design Systems Field Guide is a 148-page e-book for designers and engineers who are tired of component libraries nobody uses. It focuses on the organizational side of design systems: naming that sticks, tokens that survive redesigns, documentation people read, and a rollout plan that does not stall after the pilot.\n\nThe book is organized into eight chapters that follow a real adoption effort from first audit to steady releases. Each chapter closes with a short worksheet or checklist you can copy into your team's workspace, and the case notes describe what worked and what had to be rethought in real product teams.\n\nA companion workbook archive includes printable checklists, a token naming worksheet, and a release note template.\n\nIncluded: 148-page PDF e-book, adoption checklist, token naming worksheet, and release note template.",
    motif: "specimen",
    palette: {
      paper: "#f3efe4",
      soft: "#e4dccb",
      ink: "#191919",
      accent: "#ff6b4a",
      secondary: "#2b50e8",
    },
    imageAlt:
      "Design Systems Field Guide preview: a large letter A and lowercase a on a warm paper cover.",
    features: [
      "148-page PDF e-book",
      "Adoption & rollout checklists",
      "Token naming worksheets",
      "Release note templates",
    ],
    createdDaysAgo: 12,
    reviewedDaysAgo: 10,
    files: [
      {
        name: "Design-Systems-Field-Guide.pdf",
        type: "pdf",
        title: "Design Systems Field Guide",
        lines: [
          "Chapter 1: Starting with an honest component audit",
          "Chapter 2: Primitive, semantic, and component tokens",
          "Chapter 3: Naming conventions that survive redesigns",
          "Chapter 4: Documentation people actually read",
          "Chapter 5: Piloting on one surface without breaking others",
          "Chapter 6: Release cadence and contribution models",
          "Chapter 7: Measuring adoption and retiring legacy styles",
          "Chapter 8: Keeping the system healthy after year one",
          "",
          "Personal license for the purchasing buyer. Companion workbook in the archive.",
        ],
      },
      {
        name: "design-systems-field-guide-workbook.zip",
        type: "zip",
        entries: [
          {
            name: "README.txt",
            data: "Design Systems Field Guide - Companion Workbook\nPersonal license for the purchasing buyer.\n",
          },
          {
            name: "checklists/adoption-checklist.md",
            data: "# Adoption checklist\n\n- [ ] Audit one-off components and patterns\n- [ ] Pick a pilot surface and define success\n- [ ] Publish token naming rules\n- [ ] Schedule a recurring release window\n- [ ] Track migration progress by surface\n",
          },
          {
            name: "worksheets/token-naming.csv",
            data: "layer,example,guidance\nprimitive,blue-600,raw palette values\nsemantic,surface-raised,purpose-based aliases\ncomponent,button-primary-radius,component-specific only when needed\n",
          },
        ],
      },
    ],
  },
];

const SELLER_APPLICATIONS = [
  {
    buyer: "tessa",
    storeName: "Copperleaf Paper Co.",
    slug: "copperleaf-paper-co",
    description:
      "Hand-bound notebooks, printable paper goods, and slow-stationery templates for planners and journalers.",
    status: "pending",
    submittedDaysAgo: 2,
    reviewedDaysAgo: null,
    rejectionReason: null,
  },
  {
    buyer: "ravi",
    storeName: "Menon Motion Lab",
    slug: "menon-motion-lab",
    description: "Motion presets and transitions for editors.",
    status: "rejected",
    submittedDaysAgo: 6,
    reviewedDaysAgo: 4,
    rejectionReason:
      "Please describe the products you plan to sell in more detail and include a link to a portfolio or prior work.",
  },
];

const ORDERS = [
  {
    number: "PM-SEED-0001",
    buyer: "alex",
    status: "paid",
    createdDaysAgo: 19,
    paidDaysAgo: 18,
    items: ["harbor-ui-kit", "fieldnote-grotesk"],
  },
  {
    number: "PM-SEED-0002",
    buyer: "alex",
    status: "paid",
    createdDaysAgo: 16,
    paidDaysAgo: 15,
    items: ["golden-hour-lightroom-presets"],
  },
  {
    number: "PM-SEED-0003",
    buyer: "nadia",
    status: "paid",
    createdDaysAgo: 15,
    paidDaysAgo: 14,
    items: ["margin-serif"],
  },
  {
    number: "PM-SEED-0004",
    buyer: "nadia",
    status: "paid",
    createdDaysAgo: 13,
    paidDaysAgo: 12,
    items: ["almanac-design-system"],
  },
  {
    number: "PM-SEED-0005",
    buyer: "tom",
    status: "paid",
    createdDaysAgo: 12,
    paidDaysAgo: 11,
    items: ["harbor-ui-kit"],
  },
  {
    number: "PM-SEED-0006",
    buyer: "linh",
    status: "paid",
    createdDaysAgo: 10,
    paidDaysAgo: 9,
    items: ["golden-hour-lightroom-presets", "risograph-grain-textures"],
  },
  {
    number: "PM-SEED-0007",
    buyer: "omar",
    status: "paid",
    createdDaysAgo: 9,
    paidDaysAgo: 8,
    items: ["fieldnote-grotesk"],
  },
  {
    number: "PM-SEED-0008",
    buyer: "omar",
    status: "paid",
    createdDaysAgo: 7,
    paidDaysAgo: 6,
    items: ["paper-lantern-icon-set"],
  },
  {
    number: "PM-SEED-0009",
    buyer: "nadia",
    status: "paid",
    createdDaysAgo: 6,
    paidDaysAgo: 5,
    items: ["quiet-hours-ambient-loops"],
  },
  {
    number: "PM-SEED-0010",
    buyer: "tom",
    status: "pending_payment",
    createdDaysAgo: 1,
    paidDaysAgo: null,
    items: ["quiet-hours-ambient-loops"],
  },
  {
    number: "PM-SEED-0011",
    buyer: "alex",
    status: "paid",
    createdDaysAgo: 22,
    paidDaysAgo: 21,
    items: ["modern-dashboard-ui"],
  },
  {
    number: "PM-SEED-0012",
    buyer: "nadia",
    status: "paid",
    createdDaysAgo: 21,
    paidDaysAgo: 20,
    items: ["portfolio-template"],
  },
  {
    number: "PM-SEED-0013",
    buyer: "tom",
    status: "paid",
    createdDaysAgo: 20,
    paidDaysAgo: 19,
    items: ["react-admin-template"],
  },
  {
    number: "PM-SEED-0014",
    buyer: "linh",
    status: "paid",
    createdDaysAgo: 18,
    paidDaysAgo: 17,
    items: ["social-media-kit"],
  },
  {
    number: "PM-SEED-0015",
    buyer: "omar",
    status: "paid",
    createdDaysAgo: 17,
    paidDaysAgo: 16,
    items: ["code-editor-theme"],
  },
  {
    number: "PM-SEED-0016",
    buyer: "tessa",
    status: "paid",
    createdDaysAgo: 16,
    paidDaysAgo: 15,
    items: ["3d-illustration-pack"],
  },
  {
    number: "PM-SEED-0017",
    buyer: "tessa",
    status: "paid",
    createdDaysAgo: 14,
    paidDaysAgo: 13,
    items: ["modern-website-template"],
  },
  {
    number: "PM-SEED-0018",
    buyer: "ravi",
    status: "paid",
    createdDaysAgo: 13,
    paidDaysAgo: 12,
    items: ["modern-website-template"],
  },
  {
    number: "PM-SEED-0019",
    buyer: "alex",
    status: "paid",
    createdDaysAgo: 12,
    paidDaysAgo: 11,
    items: ["modern-website-template"],
  },
  {
    number: "PM-SEED-0020",
    buyer: "linh",
    status: "paid",
    createdDaysAgo: 11,
    paidDaysAgo: 10,
    items: ["modern-website-template"],
  },
  {
    number: "PM-SEED-0021",
    buyer: "ravi",
    status: "paid",
    createdDaysAgo: 10,
    paidDaysAgo: 9,
    items: ["design-systems-field-guide"],
  },
  {
    number: "PM-SEED-0022",
    buyer: "tessa",
    status: "paid",
    createdDaysAgo: 8,
    paidDaysAgo: 7,
    items: ["design-systems-field-guide"],
  },
];

const REVIEWS = [
  {
    product: "harbor-ui-kit",
    buyer: "tom",
    rating: 5,
    title: "The spacing scale alone paid for it",
    body: "I rebuilt our settings screen in an afternoon and it already feels more consistent than the app we had been polishing for months. The dark theme tokens carried over without a single hardcoded color, and the empty states are genuinely thoughtful. Documentation is short where it should be and detailed where it matters.",
    createdDaysAgo: 7,
  },
  {
    product: "harbor-ui-kit",
    buyer: "alex",
    rating: 5,
    title: "Finally a kit that behaves like a real product",
    body: "The dashboard layouts saved me a full week of fiddling. Components are composed sensibly, names match the Figma library, and the filter bar handles keyboard focus out of the box. I would love a few more chart primitives, but what is here is excellent.",
    createdDaysAgo: 11,
  },
  {
    product: "fieldnote-grotesk",
    buyer: "omar",
    rating: 5,
    title: "Quietly excellent at every size",
    body: "I bought it for interface labels and ended up using it for long articles too. The italics are properly drawn, tabular figures line up in pricing tables, and the variable file makes the weight axis easy to tune. It pairs well with a louder serif for headlines.",
    createdDaysAgo: 5,
  },
  {
    product: "margin-serif",
    buyer: "nadia",
    rating: 4,
    title: "Gorgeous display serif, slightly fussy at small sizes",
    body: "At headline sizes it is stunning, with sharp serifs and real personality on the page. I would not set body copy in the Display style, but that is what the optical sizes are for, and the Caption cut holds up nicely. The specimen gives good guidance on tracking.",
    createdDaysAgo: 9,
  },
  {
    product: "golden-hour-lightroom-presets",
    buyer: "linh",
    rating: 4,
    title: "Golden hour without the wait",
    body: "I shot a set of portraits at dusk and the RAW presets gave me a lovely starting point. Skin tones stayed believable, and dialing intensity back to about seventy percent made them feel natural. The JPEG presets are a little strong on warm scenes, so start gentle there.",
    createdDaysAgo: 4,
  },
  {
    product: "almanac-design-system",
    buyer: "nadia",
    rating: 5,
    title: "The token documentation is the real product",
    body: "We have two brands sharing one component library now, and Almanac showed us exactly how to structure the semantic layer without duplicating everything. The rollout playbook helped me explain the migration to stakeholders. It is a serious system, not just a pretty Figma file.",
    createdDaysAgo: 6,
  },
  {
    product: "risograph-grain-textures",
    buyer: "linh",
    rating: 5,
    title: "Real scans, not a digital filter",
    body: "You can tell these came off paper. The ink grain and halftone sets layer beautifully over flat poster colors, and the transparent PNGs make it trivial to mask them to type. I used three textures on a print poster and they held up at full size.",
    createdDaysAgo: 3,
  },
  {
    product: "quiet-hours-ambient-loops",
    buyer: "nadia",
    rating: 5,
    title: "Disappears into the background in the best way",
    body: "I have been using the Night Room loops while working and the Open Window set under a short film edit. There is no audible seam at the loop point, which is rare for packs like this. The 16-bit files are handy when disk space matters on a laptop.",
    createdDaysAgo: 2,
  },
  {
    product: "modern-dashboard-ui",
    buyer: "alex",
    rating: 5,
    title: "Shipped our analytics screens in a weekend",
    body: "The overview, revenue, and customer screens mapped almost one-to-one onto what our team needed. Tokens are tidy, the dark theme did not need a single hardcoded color, and the chart wrappers handled empty and loading states without extra work. The Figma variables matched the coded components, which made handoff painless.",
    createdDaysAgo: 16,
  },
  {
    product: "portfolio-template",
    buyer: "nadia",
    rating: 5,
    title: "Quiet, quick, and genuinely responsive",
    body: "I moved my case studies over in an evening. The grid holds up on a phone without feeling cramped, and the contact form markup was easy to wire to my own endpoint. The accent color is restrained enough that my project images still lead. Exactly what a portfolio should do.",
    createdDaysAgo: 14,
  },
  {
    product: "react-admin-template",
    buyer: "tom",
    rating: 5,
    title: "The typed API layer is worth the price",
    body: "I have bought admin templates that were a pile of screens with no structure. This one is organized by feature, the API client is typed end to end, and the route guards were simple to adapt to our permissions. I removed what we did not need and had our first internal tool running in two days.",
    createdDaysAgo: 13,
  },
  {
    product: "social-media-kit",
    buyer: "linh",
    rating: 5,
    title: "A month of posts without starting from blank",
    body: "The carousel and quote layouts cover most of what I post for clients. Swapping brand styles in Figma updated every artboard at once, and the export sizes are spelled out clearly. My only note is that I would happily pay for a second set of layouts later in the year.",
    createdDaysAgo: 12,
  },
  {
    product: "code-editor-theme",
    buyer: "omar",
    rating: 5,
    title: "Easy on the eyes after eight hours",
    body: "The dark variant is calm without washing out syntax, and the amber keywords against indigo are readable all day. I switched to the warm light theme for daytime reviews and the colors map consistently. The tokens file made it easy to port the same palette to my terminal.",
    createdDaysAgo: 11,
  },
  {
    product: "3d-illustration-pack",
    buyer: "tessa",
    rating: 5,
    title: "Consistent lighting across every render",
    body: "You can tell all sixty illustrations came from one lighting rig. They sit together on a landing page without looking like a tag sale, and the transparent PNGs drop straight onto our brand colors. The Blender scenes opened cleanly and let me recolor two props for a campaign.",
    createdDaysAgo: 10,
  },
  {
    product: "modern-website-template",
    buyer: "tessa",
    rating: 5,
    title: "Launched my studio site the same day",
    body: "I bought this in the morning and had my portfolio live by dinner. The sections are clean and reusable, the responsive behavior on my phone is flawless, and the customization guide explained exactly which variables to change. The discount made it an easy decision.",
    createdDaysAgo: 9,
  },
  {
    product: "modern-website-template",
    buyer: "ravi",
    rating: 5,
    title: "Clean markup and sensible tokens",
    body: "The code is readable, which is rare for a template at this price. Semantic color tokens meant switching to our brand palette took about ten minutes, and the light theme still looks deliberate. The Figma file mirrored the sections closely enough to hand off to our designer.",
    createdDaysAgo: 8,
  },
  {
    product: "modern-website-template",
    buyer: "alex",
    rating: 5,
    title: "Customizing it took one afternoon",
    body: "The template is responsive out of the box and the docs are short in the right places. I added a pricing section and swapped the type scale without fighting the layout. The only thing I had to look up was where to change the logo, and that was documented too.",
    createdDaysAgo: 7,
  },
  {
    product: "modern-website-template",
    buyer: "linh",
    rating: 4,
    title: "Great template, wanted a few more page layouts",
    body: "Visually it is clean and modern, and the responsive breakpoints are handled carefully. I would have liked one or two more alternative page layouts for pricing and about, though the section blocks are easy enough to rearrange yourself. Good value at the sale price.",
    createdDaysAgo: 6,
  },
  {
    product: "design-systems-field-guide",
    buyer: "ravi",
    rating: 5,
    title: "The adoption chapters are the real value",
    body: "Most design system books stop at tokens and components. This one spends its best chapters on the human part: picking a pilot surface, writing documentation people read, and retiring old styles without a fight. I brought the adoption checklist to our planning meeting and it changed the conversation.",
    createdDaysAgo: 5,
  },
  {
    product: "design-systems-field-guide",
    buyer: "tessa",
    rating: 5,
    title: "Short, practical, and honest",
    body: "At 148 pages it respects your time, and every chapter ends with something you can actually use. The token naming worksheet solved an argument our team had been having for a month. The case notes are candid about what failed, which made the advice easier to trust.",
    createdDaysAgo: 4,
  },
];

// ---------------------------------------------------------------------------
// Seeding helpers
// ---------------------------------------------------------------------------

function fileDescriptors(product) {
  return product.files.map((spec) => {
    const buffer =
      spec.type === "pdf"
        ? buildPdf(spec.title, spec.lines)
        : buildZip(
            spec.entries.map((entry) => ({
              name: entry.name,
              data: entry.data,
            })),
          );
    const meta = validateProductFileUpload(buffer, encodeURIComponent(spec.name));
    return { buffer, meta };
  });
}

/**
 * Creates a password sign-in account directly with Better Auth's own password
 * hashing, mirroring the documents its MongoDB adapter writes. This keeps the
 * seed independent of HTTP sessions and works on standalone MongoDB as well as
 * replica sets.
 */
async function ensureUser(collections, now, { name, email, password, role }) {
  const normalizedEmail = email.toLowerCase();
  let user = await collections.users.findOne({ email: normalizedEmail });

  if (!user) {
    const userId = new ObjectId();
    user = {
      _id: userId,
      email: normalizedEmail,
      emailVerified: false,
      name,
      role,
      status: "active",
      suspendedAt: null,
      suspensionReason: null,
      createdAt: now,
      updatedAt: now,
    };
    await collections.users.insertOne(user);
    await collections.accounts.insertOne({
      _id: new ObjectId(),
      accountId: String(userId),
      providerId: "credential",
      userId,
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      scope: null,
      password: await hashPassword(password),
      createdAt: now,
      updatedAt: now,
    });
  }

  await collections.users.updateOne(
    { _id: user._id },
    {
      $set: {
        name,
        role,
        status: "active",
        suspendedAt: null,
        suspensionReason: null,
        updatedAt: now,
      },
    },
  );
  // Seeding is not a browser session; drop any stray sessions for the seed user.
  await collections.sessions.deleteMany({ userId: user._id });

  return user._id;
}

async function ensureCategory(collections, now, category) {
  const existing = await collections.categories.findOne({ slug: category.slug });
  if (existing) {
    return existing._id;
  }

  const doc = {
    name: category.name,
    slug: category.slug,
    description: category.description,
    parentId: null,
    isActive: true,
    sortOrder: category.sortOrder,
    createdAt: now,
    updatedAt: now,
  };
  const result = await collections.categories.insertOne(doc);
  return result.insertedId;
}

async function ensureSellerApplication(collections, now, application) {
  const existing = await collections.sellerApplications.findOne({ userId: application.userId });
  if (existing) {
    return { id: existing._id, inserted: false, doc: existing };
  }

  const submittedAt = daysAgo(now, application.submittedDaysAgo);
  const reviewedAt =
    application.reviewedDaysAgo === null ? null : daysAgo(now, application.reviewedDaysAgo);
  const doc = {
    userId: application.userId,
    storeName: application.storeName,
    slug: application.slug,
    description: application.description,
    status: application.status,
    rejectionReason: application.rejectionReason,
    submittedAt,
    reviewedAt,
    createdAt: submittedAt,
    updatedAt: reviewedAt ?? submittedAt,
  };
  const result = await collections.sellerApplications.insertOne(doc);
  return { id: result.insertedId, inserted: true, doc: { ...doc, _id: result.insertedId } };
}

async function ensureProduct(collections, now, product, { sellerId, categoryId }) {
  const existing = await collections.products.findOne({ slug: product.slug });
  if (existing) {
    return { id: existing._id, inserted: false, doc: existing };
  }

  const productId = new ObjectId();
  const createdAt = daysAgo(now, product.createdDaysAgo);
  const submittedAt = daysAgo(now, product.submittedDaysAgo ?? product.createdDaysAgo - 1);
  const reviewedAt =
    product.reviewedDaysAgo === null || product.reviewedDaysAgo === undefined
      ? null
      : daysAgo(now, product.reviewedDaysAgo);
  const status = product.status ?? "approved";
  const nowForDocs = reviewedAt ?? submittedAt ?? createdAt;

  // Preview image
  const coverBytes = buildCover(product.motif, product.palette);
  const imageName = `${product.slug}-preview.png`;
  const imageMeta = validateImageUpload(coverBytes, encodeURIComponent(imageName));
  const imageKey = await saveStoredBuffer("images", imageMeta.extension, coverBytes, {
    contentType: imageMeta.mimeType,
  });
  const imageId = new ObjectId();
  await collections.productImages.insertOne({
    _id: imageId,
    productId,
    sellerId,
    storageKey: imageKey,
    originalName: imageMeta.originalName,
    extension: imageMeta.extension,
    mimeType: imageMeta.mimeType,
    sizeBytes: imageMeta.sizeBytes,
    alt: product.imageAlt,
    createdAt,
    updatedAt: createdAt,
  });

  // Private delivery files
  const fileIds = [];
  for (const descriptor of fileDescriptors(product)) {
    const storageKey = await saveStoredBuffer(
      "files",
      descriptor.meta.extension,
      descriptor.buffer,
      { contentType: descriptor.meta.mimeType },
    );
    const fileId = new ObjectId();
    await collections.productFiles.insertOne({
      _id: fileId,
      productId,
      sellerId,
      storageKey,
      originalName: descriptor.meta.originalName,
      extension: descriptor.meta.extension,
      mimeType: descriptor.meta.mimeType,
      sizeBytes: descriptor.meta.sizeBytes,
      createdAt,
      updatedAt: createdAt,
    });
    fileIds.push(fileId);
  }

  const doc = {
    _id: productId,
    sellerId,
    categoryId,
    title: product.title,
    slug: product.slug,
    summary: product.summary,
    description: product.description,
    tags: product.tags,
    priceMinor: product.priceMinor,
    compareAtPriceMinor: product.compareAtPriceMinor ?? null,
    features: product.features ?? [],
    currency: SEED_CURRENCY,
    licenseType: product.licenseType,
    status,
    revision: 1,
    featured: status === "approved" ? Boolean(product.featured) : false,
    ratingAvg: 0,
    ratingCount: 0,
    totalSales: 0,
    fileIds,
    imageIds: [imageId],
    coverImageId: imageId,
    moderationReason: null,
    submittedAt: submittedAt,
    reviewedAt: reviewedAt,
    archivedAt: null,
    createdAt: createdAt,
    updatedAt: nowForDocs,
  };

  await collections.products.insertOne(doc);
  return { id: productId, inserted: true, doc };
}

const DISCOUNTS = [
  {
    code: "WELCOME10",
    type: "percent",
    percentBps: 1000,
    amountMinor: null,
    minSubtotalMinor: 2000,
    isActive: true,
  },
];

function seedPaymentReference(orderNumber) {
  return `pm_seed_${orderNumber.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
}

async function ensurePaidOrderRecords(collections, { order, buyerId, paidAt, amountMinor }) {
  // Keep existing seed rows convergent (idempotent) without re-running side effects.
  const orderId = order._id;
  const seedRef = seedPaymentReference(order.orderNumber);
  const gatewayTransactionId = `SEEDBANK${order.orderNumber.replace(/[^0-9A-Z]/g, "")}`;
  const gatewayValidationId = `SEEDVAL${order.orderNumber.replace(/[^0-9A-Z]/g, "")}`;

  const existingPayment = await collections.payments.findOne({ orderId });
  const paymentId = existingPayment?._id ?? new ObjectId();
  if (!existingPayment) {
    await collections.payments.insertOne({
      _id: paymentId,
      orderId,
      buyerUserId: buyerId,
      provider: "sslcommerz",
      providerReference: seedRef,
      gatewayTransactionId,
      gatewayValidationId,
      amountMinor,
      currency: SEED_CURRENCY,
      status: "succeeded",
      failureCode: null,
      paidAt,
      createdAt: order.createdAt,
      updatedAt: paidAt,
    });
  } else if (existingPayment.provider !== "sslcommerz") {
    // Legacy seed documents used the removed manual provider.
    await collections.payments.updateOne(
      { _id: paymentId },
      {
        $set: {
          provider: "sslcommerz",
          providerReference: seedRef,
          gatewayTransactionId,
          gatewayValidationId,
          status: "succeeded",
          failureCode: null,
          paidAt,
          updatedAt: paidAt,
        },
      },
    );
  }

  // The fake seed gateway reference intentionally is not a real SSLCommerz audit trail;
  // audit rows still mirror the normalized shape with no raw gateway payloads.
  await collections.paymentAttempts.updateOne(
    { tranId: seedRef },
    {
      $setOnInsert: {
        _id: new ObjectId(),
        orderId,
        paymentId,
        buyerUserId: buyerId,
        provider: "sslcommerz",
        tranId: seedRef,
        amountMinor,
        currency: SEED_CURRENCY,
        status: "succeeded",
        sessionKey: null,
        gatewayUrl: null,
        gatewayTransactionId,
        gatewayValidationId,
        verificationResult: "valid",
        verificationAttempts: 1,
        failureCode: null,
        verifiedAt: paidAt,
        completedAt: paidAt,
        expiresAt: null,
        createdAt: paidAt,
        updatedAt: paidAt,
      },
    },
    { upsert: true },
  );

  for (const item of order.items) {
    await collections.entitlements.updateOne(
      { orderId, productId: item.productId },
      {
        $setOnInsert: {
          _id: new ObjectId(),
          orderId,
          buyerUserId: buyerId,
          productId: item.productId,
          sellerId: item.sellerId,
          status: "active",
          grantedAt: paidAt,
          revokedAt: null,
          createdAt: paidAt,
          updatedAt: paidAt,
        },
      },
      { upsert: true },
    );
  }
}

async function ensureDiscount(collections, now, discount) {
  const existing = await collections.discounts.findOne({ code: discount.code });
  if (existing) {
    return false;
  }

  await collections.discounts.insertOne({
    _id: new ObjectId(),
    code: discount.code,
    type: discount.type,
    percentBps: discount.percentBps,
    amountMinor: discount.amountMinor,
    currency: SEED_CURRENCY,
    minSubtotalMinor: discount.minSubtotalMinor,
    isActive: discount.isActive,
    startsAt: null,
    endsAt: null,
    maxRedemptions: null,
    redemptionCount: 0,
    createdAt: now,
    updatedAt: now,
  });
  return true;
}

async function ensureOrder(collections, now, order, { buyerId, productBySlug }) {
  const existing = await collections.orders.findOne({ orderNumber: order.number });
  if (existing) {
    // Converge legacy seed orders written before discounts and verified payments existed.
    if (existing.discountMinor === undefined || existing.discountCode === undefined) {
      // One atomic update: document validators reject a partially migrated document.
      await collections.orders.updateOne(
        { _id: existing._id },
        {
          $set: {
            discountMinor: existing.discountMinor ?? 0,
            discountCode: existing.discountCode ?? null,
            "items.$[item].discountMinor": 0,
          },
        },
        { arrayFilters: [{ "item.discountMinor": { $exists: false } }] },
      );
      existing.discountMinor = existing.discountMinor ?? 0;
      existing.discountCode = existing.discountCode ?? null;
    }
    if (existing.status === "paid") {
      await ensurePaidOrderRecords(collections, {
        order: existing,
        buyerId,
        paidAt: existing.paidAt ?? existing.updatedAt ?? now,
        amountMinor: existing.totalMinor,
      });
    }
    return { inserted: false, doc: existing };
  }

  const items = order.items.map((slug) => {
    const product = productBySlug.get(slug);
    if (!product) {
      throw new Error(`Seed order ${order.number} references unknown product ${slug}.`);
    }
    const { commissionMinor, sellerEarningsMinor } = splitSale(product.priceMinor);
    return {
      productId: product._id,
      sellerId: product.sellerId,
      titleSnapshot: product.title,
      priceMinor: product.priceMinor,
      quantity: 1,
      subtotalMinor: product.priceMinor,
      discountMinor: 0,
      licenseTypeSnapshot: product.licenseType,
      commissionMinor,
      sellerEarningsMinor,
    };
  });

  const subtotalMinor = items.reduce((sum, item) => sum + item.subtotalMinor, 0);
  const createdAt = daysAgo(now, order.createdDaysAgo);
  const paidAt = order.paidDaysAgo === null ? null : daysAgo(now, order.paidDaysAgo);
  const status = order.status;
  const isPaid = status === "paid";
  const updatedAt = paidAt ?? createdAt;

  const orderId = new ObjectId();
  const doc = {
    _id: orderId,
    orderNumber: order.number,
    buyerUserId: buyerId,
    items,
    currency: SEED_CURRENCY,
    subtotalMinor,
    discountMinor: 0,
    discountCode: null,
    totalMinor: subtotalMinor,
    status,
    paidAt,
    cancelledAt: null,
    cancelReason: null,
    createdAt,
    updatedAt,
  };
  await collections.orders.insertOne(doc);

  if (isPaid) {
    await ensurePaidOrderRecords(collections, {
      order: doc,
      buyerId,
      paidAt,
      amountMinor: subtotalMinor,
    });

    for (const item of items) {
      await collections.products.updateOne(
        { _id: item.productId },
        { $inc: { totalSales: item.quantity } },
      );
    }
  } else {
    await collections.payments.insertOne({
      _id: new ObjectId(),
      orderId,
      buyerUserId: buyerId,
      provider: "sslcommerz",
      providerReference: null,
      gatewayTransactionId: null,
      gatewayValidationId: null,
      amountMinor: subtotalMinor,
      currency: SEED_CURRENCY,
      status: "pending",
      failureCode: null,
      paidAt: null,
      createdAt,
      updatedAt,
    });
  }

  return { inserted: true, doc };
}

async function ensureReview(collections, now, review, { buyerId, productId }) {
  const existing = await collections.reviews.findOne({ productId, buyerUserId: buyerId });
  if (existing) {
    return { inserted: false, doc: existing };
  }

  const paidOrder = await collections.orders.findOne(
    { buyerUserId: buyerId, status: "paid", "items.productId": productId },
    { projection: { _id: 1 }, sort: { createdAt: -1 } },
  );
  if (!paidOrder) {
    throw new Error(
      `Seed review for product ${review.product} by ${review.buyer} needs a paid order containing that product.`,
    );
  }

  const createdAt = daysAgo(now, review.createdDaysAgo);
  const doc = {
    productId,
    buyerUserId: buyerId,
    orderId: paidOrder._id,
    rating: review.rating,
    title: review.title,
    body: review.body,
    status: "published",
    moderationReason: null,
    moderatedAt: null,
    editedAt: null,
    createdAt,
    updatedAt: createdAt,
  };
  const result = await collections.reviews.insertOne(doc);
  return { inserted: true, doc: { ...doc, _id: result.insertedId } };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (env.NODE_ENV === "production" && process.env.SEED_ALLOW_PRODUCTION !== "true") {
    throw new Error(
      "Refusing to seed with NODE_ENV=production. Set SEED_ALLOW_PRODUCTION=true only for a deliberate staging reset.",
    );
  }

  await connectToDatabase();
  await initializeDatabase();

  const now = new Date();
  const collections = {
    users: getCollection(COLLECTIONS.users),
    accounts: getCollection(COLLECTIONS.accounts),
    sessions: getCollection(COLLECTIONS.sessions),
    sellerApplications: getCollection(COLLECTIONS.sellerApplications),
    categories: getCollection(COLLECTIONS.categories),
    products: getCollection(COLLECTIONS.products),
    productImages: getCollection(COLLECTIONS.productImages),
    productFiles: getCollection(COLLECTIONS.productFiles),
    orders: getCollection(COLLECTIONS.orders),
    payments: getCollection(COLLECTIONS.payments),
    paymentAttempts: getCollection(COLLECTIONS.paymentAttempts),
    entitlements: getCollection(COLLECTIONS.entitlements),
    discounts: getCollection(COLLECTIONS.discounts),
    reviews: getCollection(COLLECTIONS.reviews),
  };

  const counters = {
    usersCreated: 0,
    applicationsCreated: 0,
    categoriesCreated: 0,
    productsCreated: 0,
    discountsCreated: 0,
    ordersCreated: 0,
    reviewsCreated: 0,
  };

  // 1. Users. Admin first so the promotion path is documented in order.
  const userIds = new Map();
  const allUsers = [
    { ...ADMIN_USER, password: DEMO_PASSWORDS.admin, role: "admin" },
    ...SELLERS.map((seller) => ({
      key: seller.key,
      name: seller.name,
      email: seller.email,
      password: DEMO_PASSWORDS.seller,
      role: "seller",
    })),
    ...BUYERS.map((buyer) => ({
      key: buyer.key,
      name: buyer.name,
      email: buyer.email,
      password: DEMO_PASSWORDS.buyer,
      role: "buyer",
    })),
  ];

  for (const user of allUsers) {
    const existed = Boolean(await collections.users.findOne({ email: user.email }));
    const id = await ensureUser(collections, now, user);
    if (!existed) {
      counters.usersCreated += 1;
    }
    userIds.set(user.key, id);
  }

  // 2. Approved seller applications.
  for (const seller of SELLERS) {
    const result = await ensureSellerApplication(collections, now, {
      userId: userIds.get(seller.key),
      storeName: seller.storeName,
      slug: seller.slug,
      description: seller.description,
      status: "approved",
      submittedDaysAgo: seller.joinedDaysAgo,
      reviewedDaysAgo: seller.joinedDaysAgo - 2,
      rejectionReason: null,
    });
    if (result.inserted) {
      counters.applicationsCreated += 1;
    }
  }

  // 3. Buyer applications in pending and rejected states.
  for (const application of SELLER_APPLICATIONS) {
    const result = await ensureSellerApplication(collections, now, {
      userId: userIds.get(application.buyer),
      storeName: application.storeName,
      slug: application.slug,
      description: application.description,
      status: application.status,
      submittedDaysAgo: application.submittedDaysAgo,
      reviewedDaysAgo: application.reviewedDaysAgo,
      rejectionReason: application.rejectionReason,
    });
    if (result.inserted) {
      counters.applicationsCreated += 1;
    }
  }

  // 4. Categories.
  const categoryIds = new Map();
  for (const category of CATEGORIES) {
    const existed = Boolean(await collections.categories.findOne({ slug: category.slug }));
    const id = await ensureCategory(collections, now, category);
    if (!existed) {
      counters.categoriesCreated += 1;
    }
    categoryIds.set(category.slug, id);
  }

  // 5. Products with preview images and private files.
  const productBySlug = new Map();
  for (const product of PRODUCTS) {
    const result = await ensureProduct(collections, now, product, {
      sellerId: userIds.get(product.seller),
      categoryId: categoryIds.get(product.category),
    });
    if (result.inserted) {
      counters.productsCreated += 1;
    }
    productBySlug.set(product.slug, result.doc);
  }

  // 6. Demo discount, orders, payments, attempts, and entitlements (paid orders increment totalSales once).
  for (const discount of DISCOUNTS) {
    const inserted = await ensureDiscount(collections, now, discount);
    if (inserted) {
      counters.discountsCreated += 1;
    }
  }
  for (const order of ORDERS) {
    const result = await ensureOrder(collections, now, order, {
      buyerId: userIds.get(order.buyer),
      productBySlug,
    });
    if (result.inserted) {
      counters.ordersCreated += 1;
    }
  }

  // 7. Published reviews from entitled buyers, then rating recomputation.
  for (const review of REVIEWS) {
    const result = await ensureReview(collections, now, review, {
      buyerId: userIds.get(review.buyer),
      productId: productBySlug.get(review.product)._id,
    });
    if (result.inserted) {
      counters.reviewsCreated += 1;
    }
  }

  const reviewedProductIds = new Set(
    REVIEWS.map((review) => productBySlug.get(review.product)._id),
  );
  for (const productId of reviewedProductIds) {
    await recomputeProductRating(productId);
  }

  // Summary
  const [usersCount, applicationsCount, categoriesCount, productsCount, ordersCount, reviewsCount] =
    await Promise.all([
      collections.users.countDocuments({}),
      collections.sellerApplications.countDocuments({}),
      collections.categories.countDocuments({}),
      collections.products.countDocuments({}),
      collections.orders.countDocuments({}),
      collections.reviews.countDocuments({ status: "published" }),
    ]);

  writeLine("PixelMart seed complete.");
  writeLine(
    `Created this run: ${counters.usersCreated} users, ${counters.applicationsCreated} applications, ` +
      `${counters.categoriesCreated} categories, ${counters.productsCreated} products, ` +
      `${counters.discountsCreated} discounts, ${counters.ordersCreated} orders, ${counters.reviewsCreated} reviews.`,
  );
  writeLine(
    `Totals now: ${usersCount} users, ${applicationsCount} seller applications, ${categoriesCount} categories, ` +
      `${productsCount} products, ${ordersCount} orders, ${reviewsCount} published reviews.`,
  );
  writeLine("");
  writeLine("Demo accounts (development only):");
  writeLine(`  Admin   ${ADMIN_USER.email}  ${DEMO_PASSWORDS.admin}`);
  writeLine(`  Sellers ${SELLERS.map((seller) => seller.email).join(", ")}`);
  writeLine(`          password: ${DEMO_PASSWORDS.seller}`);
  writeLine(`  Buyer   ${BUYERS[0].email}  ${DEMO_PASSWORDS.buyer}`);
  writeLine(
    `  Also    ${BUYERS.slice(1)
      .map((buyer) => buyer.email)
      .join(", ")}`,
  );
  writeLine(`          password: ${DEMO_PASSWORDS.buyer}`);
  writeLine("");
  writeLine(`Storefronts: ${SELLERS.map((seller) => `/sellers/${seller.slug}`).join(", ")}`);
}

main()
  .catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase().catch(() => undefined);
  });
