import express from "express";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { env } from "./config/env.js";
import { logger } from "./lib/logger.js";
import { errorHandler } from "./middleware/error-handler.js";
import { notFound } from "./middleware/not-found.js";
import { requestId } from "./middleware/request-id.js";
import healthRouter from "./modules/health/health.routes.js";
import apiRouter from "./routes/index.js";
import { authGateway, getAuthProviders } from "./routes/auth.routes.js";
import { ensureRuntimeReady } from "./lib/runtime.js";

const app = express();

app.disable("x-powered-by");

if (env.TRUST_PROXY) {
  app.set("trust proxy", 1);
}

app.use(requestId);
app.use(
  pinoHttp({
    logger,
    genReqId: (req) => req.id,
    // Health probes are high-frequency and readiness 503s are expected while dependencies recover.
    autoLogging: {
      ignore: (req) =>
        typeof req.url === "string" && (req.url === "/health" || req.url.startsWith("/health/")),
    },
    customLogLevel: (_req, res, error) => {
      if (error || res.statusCode >= 500) {
        return "error";
      }
      if (res.statusCode >= 400) {
        return "warn";
      }
      return "info";
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          path: typeof req.url === "string" ? req.url.split("?")[0] : "",
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(helmet());
app.use(
  cors({
    origin: env.CLIENT_ORIGIN,
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id", "X-File-Name"],
    exposedHeaders: [
      "X-Request-Id",
      "set-auth-token",
      "RateLimit-Limit",
      "RateLimit-Remaining",
      "RateLimit-Reset",
      "Retry-After",
    ],
    maxAge: 600,
  }),
);

// Serverless entrypoints import this app without running server.js; initialize storage,
// MongoDB, schema, and auth before any auth or versioned API route executes.
app.use(["/api/auth", "/api/v1"], (_req, _res, next) => {
  ensureRuntimeReady().then(() => next(), next);
});

// Better Auth's capability probe is public; every other /api/auth/* path goes to its raw Node handler.
app.get("/api/auth/providers", getAuthProviders);
app.use((req, res, next) => {
  if (req.path === "/api/auth" || req.path.startsWith("/api/auth/")) {
    authGateway(req, res, next);
    return;
  }

  next();
});

// Mounted after the auth gateway because Better Auth reads the raw request stream itself.
app.use(express.json({ limit: "1mb" }));
// SSLCommerz callbacks/IPN arrive as application/x-www-form-urlencoded form posts.
app.use(express.urlencoded({ extended: false, limit: "100kb" }));

app.use("/health", healthRouter);
app.use("/api/v1", apiRouter);
app.get ("/",(req,res)=>{
  res.status(200).json({
    success:true,
    message:"pixelMart API is running"
  });
});
app.use(notFound);
app.use(errorHandler);

export default app;
