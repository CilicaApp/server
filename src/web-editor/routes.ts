import { Hono } from "hono";
import type { Context } from "hono";
import type { DevReload } from "../http/dev-reload.ts";
import type { Config } from "../config.ts";
import type { AppEnv } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import type { Services } from "../services.ts";
import type { WebPages } from "../web/pages.ts";
import type { WebEditorAccess } from "./access.ts";
import type { EditorFile } from "./files.ts";

/** Where the web editor lives. */
export const WEB_EDITOR_BASE = "/app";

/** Where shared links open: `/shared/<link id>#<link secret>`, the same build in its shared-link mode. */
export const SHARED_BASE = "/shared";

/**
 * Where the desktop app sends people to touch a passkey (crypto.md §11, §18): the same build in
 * its unlock mode, `/unlock#unlock=<relay id>.<secret>` or `#add=…`.
 */
export const UNLOCK_PATH = "/unlock";

/**
 * Where someone who lost every way to unlock starts their notes over: the same build in its
 * start-over mode. The desktop app opens it in the browser too.
 */
export const START_OVER_PATH = "/start-over";

/** Hashed build files are kept forever; the document and unhashed files are checked each time. */
const IMMUTABLE = "public, max-age=31536000, immutable";

// ---------- Headers ---------- //

/**
 * The web editor's Content-Security-Policy. Everything comes from this origin: scripts (and
 * WebAssembly compiled from them, which needs `'wasm-unsafe-eval'`), stylesheets, fonts and
 * images. The only `<style>` elements allowed are the ones libraries add with this response's
 * `nonce` (scroll locking, layout animations). It talks to this server and its realtime socket,
 * plus the blob storage's origin when files live in S3. Nothing can frame it, change its
 * `<base>`, post forms elsewhere or load plugins. Script sinks take Trusted Types only, from the
 * page's sanitising `default` policy or DOMPurify's own.
 */
export function webEditorCsp(config: Config, nonce: string): string {
  const socket = new URL(config.publicUrl.origin);
  socket.protocol = socket.protocol === "https:" ? "wss:" : "ws:";
  const connect = ["'self'", socket.origin, ...storageOrigins(config)];
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    `style-src 'self' 'nonce-${nonce}'`,
    // The editor writes a few style attributes (image sizes, table columns); they can't run code
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "manifest-src 'self'",
    "worker-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "require-trusted-types-for 'script'",
    "trusted-types default dompurify",
  ].join("; ");
}

/** Origins pre-signed blob links point at when files are kept in S3-compatible storage. */
function storageOrigins(config: Config): string[] {
  if (config.env.CILICA_STORAGE !== "s3") return [];
  if (!config.env.S3_ENDPOINT) return ["https://*.amazonaws.com"];
  const endpoint = new URL(config.env.S3_ENDPOINT);
  // Virtual-hosted buckets live on a subdomain of the endpoint
  return [endpoint.origin, `${endpoint.protocol}//*.${endpoint.host}`];
}

/** Headers every web editor response carries on top of the server's own. */
function isolationHeaders(): Record<string, string> {
  return {
    // A window it opens can't reach back into it, and its memory is isolated from other sites
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
    "cross-origin-resource-policy": "same-origin",
    "origin-agent-cluster": "?1",
    "x-content-type-options": "nosniff",
  };
}

// ---------- Routes ---------- //

/**
 * Serves the web editor at `/app` (plan §18, phase 7): the app repo's web build, from a folder or
 * embedded in the binary (`WebEditorFiles`). Its document is only served to someone signed in
 * whose plan includes it, while the server offers it; otherwise `/app` shows the account pages'
 * explanation, and a signed-out visitor goes to sign in first.
 */
export class WebEditor {
  constructor(
    private readonly services: Services,
    private readonly pages: WebPages,
    /** Development: the live reload whose script the editor's page loads. */
    private readonly reload?: DevReload,
  ) {}

  /** The access rules, shared with the device middleware. */
  private get access(): WebEditorAccess {
    return this.services.webEditor;
  }

  /** `/app`, its build files, and `GET /api/v1/web-editor`. */
  routes(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();

    // Why the web editor is or isn't available to the person asking (the account pages show it)
    app.get("/api/v1/web-editor", async (c) => {
      const session = await this.services.auth.api.getSession({
        headers: c.req.raw.headers,
      });
      if (!session) throw HttpError.unauthorized();
      const { state, scope } = await this.access.access(session.user.id);
      const upgrade = await this.services.settings.get("links.upgrade");
      return c.json({
        state,
        scope,
        upgradeUrl:
          (state === "no_plan" || scope === "shared") && upgrade
            ? upgrade
            : null,
      });
    });

    // Build files: hashed assets, and the few unhashed files at the top
    app.get(`${WEB_EDITOR_BASE}/assets/:file`, (c) =>
      this.file(`assets/${c.req.param("file")}`),
    );
    app.get(
      `${WEB_EDITOR_BASE}/:file{[A-Za-z0-9_-]+\\.(?:svg|png|json)}`,
      (c) => this.file(c.req.param("file")),
    );

    // The document at every client-side path
    app.get(WEB_EDITOR_BASE, (c) => this.document(c));
    app.get(`${WEB_EDITOR_BASE}/*`, (c) => this.document(c));

    // Shared links open without an account, wherever the build is installed
    app.get(`${SHARED_BASE}/:link`, (c) => this.shared());

    // Passkey handoffs for the desktop app open for anyone, wherever the build is installed
    app.get(UNLOCK_PATH, () => this.browserPage());

    // Starting over opens for anyone signed in to this server, like the passkey page
    app.get(START_OVER_PATH, () => this.browserPage());
    return app;
  }

  /**
   * A shared link's page. It opens for anyone with the link, signed in or not, even while the
   * full web editor is turned off: that setting is about using Cilica in a browser, and a link
   * is the owner's choice to let people open one note. Without a build, or with links turned
   * off, the account pages explain what's possible instead (opening it in the app).
   */
  private async shared(): Promise<Response> {
    const offered =
      (await this.services.settings.get("sharing.enabled")) &&
      (await this.services.settings.get("sharing.links"));
    if (!offered || !(await this.access.files.available()))
      return this.unavailable();
    return this.serve();
  }

  /**
   * The pages desktop users open in the browser: touching a passkey, and starting over. They're
   * served to anyone, signed in or not, even while the web editor is turned off or outside the
   * person's plan: they only act on the person's own account, and the page itself asks them to
   * sign in. Without a build, the account pages explain instead.
   */
  private async browserPage(): Promise<Response> {
    if (!(await this.access.files.available())) return this.unavailable();
    return this.serve();
  }

  /** The editor's document, or why it can't open. */
  private async document(c: Context<AppEnv>): Promise<Response> {
    // A server without it says so to everyone, signed in or not
    const server = await this.access.serverState();
    if (server !== "ready") return this.unavailable();

    // Signing in comes first, then the plan
    const session = await this.services.auth.api.getSession({
      headers: c.req.raw.headers,
    });
    if (!session) {
      return new Response(null, {
        status: 302,
        headers: {
          location: `/signin?${new URLSearchParams({ next: WEB_EDITOR_BASE })}`,
          "cache-control": "no-store",
        },
      });
    }
    if ((await this.access.access(session.user.id)).state !== "ready")
      return this.unavailable();
    return this.serve();
  }

  /** The built document with a fresh style nonce and the editor's own headers. */
  private async serve(): Promise<Response> {
    const file = await this.access.files.get("index.html");
    if (!file) return this.unavailable();

    // A fresh style nonce for this response, handed to the page in a meta tag
    const nonce = Buffer.from(
      crypto.getRandomValues(new Uint8Array(18)),
    ).toString("base64");
    let html = (await file.body.text()).replace(
      "<head>",
      `<head><meta name="cilica-style-nonce" content="${nonce}">`,
    );

    // In development the page also loads the live reload script (same-origin, so the CSP holds)
    if (this.reload) html = this.reload.inject(html);
    return new Response(html, {
      headers: {
        ...isolationHeaders(),
        "content-type": file.type,
        "content-security-policy": webEditorCsp(this.services.config, nonce),
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "permissions-policy":
          "camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=()",
      },
    });
  }

  /** The account pages' document, which reads `GET /api/v1/web-editor` and explains. */
  private async unavailable(): Promise<Response> {
    const response = await this.pages.document();
    return new Response(response.body, {
      status: 200,
      headers: response.headers,
    });
  }

  /** One build file with the right type, cached according to its name. */
  private async file(path: string): Promise<Response> {
    const file: EditorFile | null = await this.access.files.get(path);
    if (!file)
      throw new HttpError(404, "not_found", "There's nothing at this address.");
    return new Response(file.body, {
      headers: {
        ...isolationHeaders(),
        "content-type": file.type,
        "cache-control":
          file.immutable && !this.services.config.isDevelopment
            ? IMMUTABLE
            : "no-cache",
      },
    });
  }
}
