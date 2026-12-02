import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { Config } from "../config.ts";
import type { AppEnv } from "../http/app.ts";
import { DEV_RELOAD_BASE, type DevReload } from "../http/dev-reload.ts";
import { HttpError } from "../http/errors.ts";
import { ASSET_ROUTE, HtmlBundle } from "../web/bundle.ts";
import page from "./client/index.html";

/** Where the dashboard lives. Its client-side routes are everything below it. */
export const ADMIN_BASE = "/admin";

/** The dashboard and its API. */
const ADMIN_PATHS = [ADMIN_BASE, "/api/admin"];

/** What the dashboard's own port serves besides: signing in, first-run setup and a health check. */
const SUPPORT_PATHS = ["/api/auth", "/api/setup", "/healthz"];

/**
 * Serves the admin dashboard (plan §13): one React app in `client/`, bundled by Bun's HTML import,
 * embedded in the binary and relayed with the same strict headers as the account pages. Its
 * assets live under `/admin` too, so they never mix with the account pages'.
 */
export class AdminPages {
  private readonly bundle: HtmlBundle;

  constructor(options: { development: boolean; reload?: DevReload }) {
    this.bundle = new HtmlBundle(page, { ...options, base: ADMIN_BASE });
  }

  /** The dashboard's document at every path below `/admin`, and its bundled files. */
  routes(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();
    app.get(`${ADMIN_BASE}${ASSET_ROUTE}`, (c) =>
      this.bundle.asset(c.req.param("file")),
    );
    app.get(ADMIN_BASE, () => this.bundle.document());
    app.get(`${ADMIN_BASE}/*`, () => this.bundle.document());
    return app;
  }

  /** Stops the private bundle server. */
  stop(): void {
    this.bundle.stop();
  }
}

/**
 * Keeps the dashboard where the operator put it. With `CILICA_ADMIN_PORT`, the dashboard and the
 * admin API answer only on that port (which Cilica Cloud keeps internal), and that port answers
 * nothing else beyond signing in. Requests are told apart by the listener's port, never by a header
 * a client could set.
 */
export function adminExposure(config: Config): MiddlewareHandler<AppEnv> {
  const adminPort = config.env.CILICA_ADMIN_ENABLED
    ? config.env.CILICA_ADMIN_PORT
    : undefined;
  return async (c, next) => {
    if (adminPort === undefined) return next();

    // Which listener took the request, and whether the path belongs there
    const onAdminPort =
      (c.env as { port?: number } | undefined)?.port === adminPort;
    const path = c.req.path;
    const adminPath = ADMIN_PATHS.some((prefix) => within(path, prefix));
    // Live reload answers on both ports, and only exists in development
    const devPath = within(path, DEV_RELOAD_BASE);
    const allowed = onAdminPort
      ? adminPath ||
        devPath ||
        SUPPORT_PATHS.some((prefix) => within(path, prefix))
      : !adminPath;
    if (!allowed)
      throw new HttpError(404, "not_found", "There's nothing at this address.");
    await next();
  };
}

/** Whether `path` is `prefix` or below it. */
function within(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}
