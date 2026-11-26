import type { MiddlewareHandler } from "hono";
import type { Config } from "../config.ts";
import type { AppEnv } from "./app.ts";
import { HttpError } from "./errors.ts";

/** Methods that only read. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Refuses changes to `/api/v1` made with a browser's session cookie from another site (CSRF).
 * The web editor and the account pages sign in with the server's own cookie, which is
 * `SameSite=Lax` already; this checks the `Origin` browsers send with every such request too, so
 * a change only counts when it came from this server's own pages. Requests with a bearer token
 * (the desktop app) carry no cookie authority and pass. Better Auth checks its own routes.
 */
export function sameOriginWrites(config: Config): MiddlewareHandler<AppEnv> {
  const allowed = new Set([config.publicUrl.origin]);
  if (config.adminOrigin) allowed.add(config.adminOrigin.origin);
  return async (c, next) => {
    const request = c.req.raw;
    if (
      !SAFE_METHODS.has(request.method) &&
      c.req.path.startsWith("/api/v1/") &&
      request.headers.has("cookie") &&
      !request.headers.has("authorization")
    ) {
      // Browsers send Origin on every cross-origin and every non-GET request
      const origin = request.headers.get("origin");
      const site = request.headers.get("sec-fetch-site");
      if ((origin && !allowed.has(origin)) || site === "cross-site") {
        throw HttpError.forbidden(
          "That request came from another site, so it was refused. Use Cilica from this server's own pages.",
        );
      }
    }
    await next();
  };
}
