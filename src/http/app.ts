import { join } from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { accountRoutes } from "../account/routes.ts";
import { ADMIN_BASE, AdminPages, adminExposure } from "../admin/pages.ts";
import { aiRoutes } from "../ai/routes.ts";
import { Setup } from "../account/setup.ts";
import { keyRoutes } from "../keys/routes.ts";
import { ManagementRouter } from "../manage/router.ts";
import { OPERATIONS } from "../manage/operations/index.ts";
import { realtimeRoutes } from "../realtime/routes.ts";
import { DiskBlobStore } from "../storage/blob-store.ts";
import { diskBlobRoutes, syncRoutes } from "../sync/routes.ts";
import type { Services } from "../services.ts";
import { transcriptionRoutes } from "../transcription/routes.ts";
import { WebEditor } from "../web-editor/routes.ts";
import { Home } from "../web/home.ts";
import { WebPages } from "../web/pages.ts";
import { runnerRoutes, taskRoutes } from "../tasks/routes.ts";
import { linkRoutes, shareRoutes } from "../sharing/routes.ts";
import { CLIENT_IP_HEADER, ClientAddress } from "./client-ip.ts";
import { sameOriginWrites } from "./origin.ts";
import { DevReload } from "./dev-reload.ts";
import { type ErrorBody, HttpError } from "./errors.ts";

/** Per-request values shared by middleware and handlers. */
export interface AppEnv {
  Variables: {
    requestId: string;
  };
}

/** Default cap on request bodies. Routes that take uploads set their own. */
const DEFAULT_BODY_LIMIT = 1024 * 1024;

/**
 * Builds the public HTTP application: security headers, request ids, body limits, consistent JSON
 * errors, Better Auth, the capabilities document and health checks. Feature modules add their
 * routes through `mount`.
 */
/** The server's source folder, where the browser apps' sources live. */
const SOURCE_DIR = join(import.meta.dir, "..");

export class HttpApp {
  readonly hono = new Hono<AppEnv>();
  readonly pages: WebPages;
  /** The admin dashboard's pages, unless `CILICA_ADMIN_ENABLED=false` turned it off. */
  readonly adminPages: AdminPages | undefined;
  /** Development: the live reload whose open streams `stop` closes. */
  private readonly reload: DevReload | undefined;

  constructor(private readonly services: Services) {
    const { config, logger } = services;
    const app = this.hono;

    // Every response gets a request id and strict security headers
    app.use(requestId());
    app.use(
      secureHeaders({
        strictTransportSecurity:
          config.publicUrl.protocol === "https:"
            ? "max-age=63072000; includeSubDomains"
            : false,
        contentSecurityPolicy: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
        referrerPolicy: "no-referrer",
        crossOriginResourcePolicy: "same-origin",
        permissionsPolicy: { camera: [], microphone: [], geolocation: [] },
        // Routes that need their own policy (the account pages) set it, and it's kept
        overwrite: false,
      }),
    );

    // Small bodies by default; sync, AI and transcription set their own, larger limits
    const smallBodies = bodyLimit({
      maxSize: DEFAULT_BODY_LIMIT,
      onError: () => {
        throw new HttpError(413, "too_large", "That request is too large.");
      },
    });
    app.use((c, next) =>
      c.req.path.startsWith("/api/v1/sync/") ||
      c.req.path.startsWith("/blob-data/") ||
      c.req.path.startsWith("/api/v1/ai/") ||
      c.req.path.startsWith("/api/v1/transcribe/")
        ? next()
        : smallBodies(c, next),
    );

    // The dashboard answers only on its own port when it has one
    app.use(adminExposure(config));

    // A browser's session cookie only works for changes made from this server's own pages
    app.use(sameOriginWrites(config));

    // Errors become `{ error: { code, message } }`; unexpected ones are logged, never echoed
    app.onError((error, c) => {
      const id = c.get("requestId");
      if (error instanceof HttpError) {
        const body: ErrorBody = {
          error: { code: error.code, message: error.message, requestId: id },
        };
        return c.json(body, error.status, error.headers);
      }
      logger.error("unhandled request error", {
        requestId: id,
        path: c.req.path,
        error,
      });
      const body: ErrorBody = {
        error: {
          code: "internal",
          message:
            "Something went wrong on the server. Try again, and if it keeps happening, contact the server's admin.",
          requestId: id,
        },
      };
      return c.json(body, 500);
    });
    app.notFound((c) =>
      c.json<ErrorBody>(
        {
          error: {
            code: "not_found",
            message: "There's nothing at this address.",
          },
        },
        404,
      ),
    );

    // Health: liveness never touches dependencies; readiness checks the database
    app.get("/healthz", (c) => c.json({ ok: true }));
    app.get("/readyz", async (c) => {
      const ok = await services.db.ping();
      return c.json({ ok }, ok ? 200 : 503);
    });

    // Development (not tests): open pages reload when their sources or the web editor's build change
    const reload =
      config.env.NODE_ENV === "development"
        ? DevReload.start([
            { dir: join(SOURCE_DIR, "web/client") },
            { dir: join(SOURCE_DIR, "admin/client") },
            // Vite writes index.html last, so a rebuild is complete once it changes
            ...(config.env.CILICA_WEB_EDITOR_DIR
              ? [
                  {
                    dir: config.env.CILICA_WEB_EDITOR_DIR,
                    only: (path: string) => path === "index.html",
                  },
                ]
              : []),
          ])
        : undefined;
    this.reload = reload;
    if (reload) app.route("/", reload.routes());

    // Public description of this server
    app.get("/.well-known/cilica", async (c) => {
      c.header("cache-control", "public, max-age=60");
      return c.json(await services.capabilities.document());
    });

    // Better Auth owns everything under /api/auth. It reads the client's address only from the
    // header set here, so its sign-in limits count the same address as every other limit
    const addresses = ClientAddress.fromConfig(config);
    app.on(["GET", "POST"], "/api/auth/*", async (c) => {
      const forwarded = new Headers(c.req.raw.headers);
      const address = addresses.of(c);
      if (address) forwarded.set(CLIENT_IP_HEADER, address);
      else forwarded.delete(CLIENT_IP_HEADER);
      const response = await services.auth.handler(
        new Request(c.req.raw, { headers: forwarded }),
      );
      // Better Auth says how long to wait in X-Retry-After; clients follow the standard header
      const wait = response.headers.get("x-retry-after");
      if (
        response.status !== 429 ||
        !wait ||
        response.headers.has("retry-after")
      )
        return response;
      const headers = new Headers(response.headers);
      headers.set("retry-after", wait);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    });

    // Versioned client API; the AI gateway first, since it also accepts sign-in as `x-api-key`,
    // then the task runner's routes, which sign in with a job token. A sub-app's middleware
    // reaches every later route under its prefix, so the order matters
    app.route("/api/v1", aiRoutes(services));
    app.route("/api/v1/runner", runnerRoutes(services));

    // Routes that also take a shared link's session, ahead of the ones that need an account
    app.route("/api/v1/links", linkRoutes(services));
    app.route("/api/v1/sync", syncRoutes(services));
    app.route("/api/v1/realtime", realtimeRoutes(services));
    app.route("/api/v1/shares", shareRoutes(services));

    app.route("/api/v1", taskRoutes(services));
    app.route("/api/v1", accountRoutes(services));
    app.route("/api/v1", keyRoutes(services));
    if (services.blobStore instanceof DiskBlobStore) {
      app.route("/blob-data", diskBlobRoutes(services.blobStore));
    }
    app.route("/api/v1/transcribe", transcriptionRoutes(services));

    // First-run setup of the owner account
    app.route("/api/setup", new Setup(services).routes());

    // Administration: the management API for services, and the same operations for the dashboard
    const management = new ManagementRouter(services, OPERATIONS);
    app.route("/api/manage/v1", management.apiKeyRoutes());
    if (config.adminOrigin) {
      app.route("/api/admin", management.adminRoutes());
      this.adminPages = new AdminPages({
        development: config.isDevelopment,
        reload,
      });
      app.route("/", this.adminPages.routes());
    }

    // Account pages people see in a browser: sign in, device approval, password reset, link landing
    // While the server has no owner, its root leads to first-run setup on the dashboard
    const adminOrigin = config.adminOrigin;
    const setup = new Setup(services);
    const home = new Home(services);
    app.route("/", home.routes());
    this.pages = new WebPages({
      development: config.isDevelopment,
      reload,
      setupUrl: adminOrigin
        ? async () =>
            (await setup.needed())
              ? setupLocation(adminOrigin, config.publicUrl)
              : null
        : undefined,
      home: (headers) => home.destination(headers),
    });

    // The web editor at /app, for plan holders (it explains itself through the account pages)
    app.route("/", new WebEditor(services, this.pages, reload).routes());
    app.route("/", this.pages.routes());
  }

  /** Mounts a feature module's routes under `path`. */
  mount(path: string, routes: Hono<AppEnv>): void {
    this.hono.route(path, routes);
  }

  /**
   * Ends what would keep a graceful stop waiting: development's live reload streams never finish
   * on their own, so `server.stop()` would wait on them forever (a `bun --hot` reload hung with a
   * page open). Call before stopping the server; the pages reconnect to whatever runs next.
   */
  stop(): void {
    this.reload?.stop();
  }
}

/**
 * The dashboard's first-run setup page as a redirect target: a path when the dashboard shares the
 * public origin, a full URL when it has its own port or address.
 */
function setupLocation(adminOrigin: URL, publicUrl: URL): string {
  const path = `${ADMIN_BASE}/setup`;
  return adminOrigin.origin === publicUrl.origin
    ? path
    : new URL(path, adminOrigin).href;
}
