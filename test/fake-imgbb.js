import http from "node:http";

export const IMGBB_TEST_API_KEY = "test-imgbb-key-0000000000000000";

/**
 * Fake ImgBB backend used by tests. Uploads stay on localhost; returned image
 * URLs are canonical i.ibb.co links so validation matches production responses.
 */
export async function startFakeImgBbServer() {
  const state = {
    uploadCalls: [],
    failures: [], // Shifted per upload: HTTP status number, or "hang" to never reply.
    counter: 0,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/1/upload") {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("latin1");
      const keyMatch = raw.match(/name="key"\r\n\r\n([^\r\n]*)/);
      const nameMatch = raw.match(/name="name"\r\n\r\n([^\r\n]*)/);
      const fileMatch = raw.match(/filename="([^"]*)"/);
      state.uploadCalls.push({
        key: keyMatch ? keyMatch[1] : null,
        name: nameMatch ? nameMatch[1] : null,
        filename: fileMatch ? fileMatch[1] : null,
        contentType: req.headers["content-type"] ?? "",
        bodyLength: Buffer.byteLength(raw, "latin1"),
      });

      const failure = state.failures.shift();
      if (failure === "hang") {
        return;
      }
      if (typeof failure === "number") {
        res.writeHead(failure, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, status: failure }));
        return;
      }

      state.counter += 1;
      const providerId = `img${state.counter}abc`;
      const extension = fileMatch && /\.([a-z0-9]+)$/i.test(fileMatch[1])
        ? fileMatch[1].split(".").pop().toLowerCase()
        : "png";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          status: 200,
          data: {
            id: providerId,
            url: `https://i.ibb.co/${providerId}/image.${extension}`,
            display_url: `https://i.ibb.co/${providerId}/image.${extension}`,
            width: 1,
            height: 1,
            image: { mime: extension === "jpg" ? "image/jpeg" : `image/${extension}` },
          },
        }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "not_found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

/**
 * In-memory ImgBB client for migration unit tests. It mirrors the real
 * client's safe metadata and can inject retryable/fatal failures and corrupted
 * downloaded bytes without making network calls.
 */
export class FakeImgBbClient {
  constructor({ bytes, width = 1, height = 1 } = {}) {
    this.remote = new Map();
    this.uploadCalls = [];
    this.downloadCalls = [];
    this.uploadOutcomes = []; // Functions or Error instances consumed per upload attempt.
    this.downloadOutcomes = []; // Error instances or Buffer overrides consumed per download.
    this.counter = 0;
    this.width = width;
    this.height = height;
    if (bytes) {
      this.defaultBytes = Buffer.from(bytes);
    }
  }

  async uploadImage({ buffer, extension, mimeType, originalName }) {
    this.uploadCalls.push({
      bytes: Buffer.from(buffer),
      extension,
      mimeType,
      originalName,
    });
    const outcome = this.uploadOutcomes.shift();
    if (outcome instanceof Error) {
      throw outcome;
    }
    if (typeof outcome === "function") {
      return outcome({ buffer, extension, mimeType, originalName });
    }

    this.counter += 1;
    const providerId = `img${this.counter}xyz`;
    const url = `https://i.ibb.co/${providerId}/image.${extension}`;
    this.remote.set(url, Buffer.from(buffer));
    return {
      provider: "imgbb",
      url,
      providerId,
      width: this.width,
      height: this.height,
      mimeType,
    };
  }

  async downloadImage(url) {
    this.downloadCalls.push(url);
    const outcome = this.downloadOutcomes.shift();
    if (outcome instanceof Error) {
      throw outcome;
    }
    if (Buffer.isBuffer(outcome)) {
      return Buffer.from(outcome);
    }
    if (!this.remote.has(url)) {
      const error = new Error("Remote image not found.");
      error.code = "IMGBB_VERIFY_FAILED";
      throw error;
    }
    return Buffer.from(this.remote.get(url));
  }
}
