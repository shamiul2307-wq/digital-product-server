import { ApiError } from "../lib/api-error.js";

function formatIssues(error) {
  return error.issues.map((issue) => ({
    path: issue.path.join(".") || "request",
    message: issue.message,
  }));
}

/**
 * Validates req.params, req.query, and/or req.body against Zod schemas and exposes
 * the parsed values on req.validated. Unknown fields are rejected where schemas
 * are strict. Validation failures map to 422 VALIDATION_ERROR.
 */
export function validate(schemas = {}) {
  return (req, _res, next) => {
    const validated = {};

    for (const key of ["params", "query", "body"]) {
      const schema = schemas[key];
      const raw = key === "body" ? (req.body ?? {}) : (req[key] ?? {});

      if (!schema) {
        validated[key] = raw;
        continue;
      }

      const result = schema.safeParse(raw);
      if (!result.success) {
        next(
          new ApiError(
            422,
            "VALIDATION_ERROR",
            "Request validation failed.",
            formatIssues(result.error),
          ),
        );
        return;
      }

      validated[key] = result.data;
    }

    req.validated = validated;
    next();
  };
}
