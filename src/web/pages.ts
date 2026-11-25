import type { Server } from "bun";
import { Hono } from "hono";
import type { AppEnv } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import page from "./client/index.html";
import { PAGE_PATHS } from "./paths.ts";

// ---------- Headers ---------- //

/**
 * Content-Security-Policy for the account pages. Everything comes from this origin: no inline
 * scripts or styles, no third-party requests, no framing (so nobody can overlay the device
 * approval button), and forms and `<base>` can't be pointed elsewhere.
 */
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  // Bun's CSS bundler inlines the woff2 files; a data: font can't run code
  "font-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

/** Bundled files are named by their content hash, so a copy can be kept forever. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * Bundled asset names: one path segment ending in a type the pages use. Bun names them like
 * `chunk-3avxrke4.js` or `inter-latin-opsz-normal-2kxbmn3f.woff2`.
 */
const ASSET_ROUTE =
  "/:file{[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*\\.(?:js|css|woff2|svg|png|map)}";

// ---------- Pages ---------- //

/** One bundled file, ready to serve. */
interface BundledFile {
  body: Uint8Array<ArrayBuffer>;
  type: string;
}

/**
 * Serves the account pages people see in a browser: sign in, create account, device approval,
 * password reset and welcome (one small React app in `client/`, bundled by Bun's HTML import).
 *
 * Bun serves HTML imports only through `Bun.serve` routes, which can't carry custom headers, so
 * the bundle lives on a private server bound to 127.0.0.1 and this class relays its files through
 * Hono. That gives every page its own CSP and `no-store`, and keeps the public server's routing in
 * one place. In production each file is fetched once and kept in memory; in development the bundle
 * is rebuilt on every page load so edits show up on refresh.
 */
export class WebPages {
  private internal: Server<undefined> | undefined;
  private readonly cache = new Map<string, Promise<BundledFile | null>>();

  constructor(private readonly options: { development: boolean }) {}

  /** The public routes: every page path, plus the bundled scripts, styles and fonts. */
  routes(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();

    // Every page is the same document; the browser code picks the view from the path
    const serve = async () => {
      const file = await this.file("/");
      if (!file) throw pageUnavailable();
      return new Response(file.body, {
        headers: {
          "content-type": file.type,
          "content-security-policy": PAGE_CSP,
          "cache-control": "no-store",
          "x-frame-options": "DENY",
        },
      });
    };
    for (const path of PAGE_PATHS) app.get(path, serve);

    // The server's address in a browser leads somewhere useful
    app.get("/", (c) => c.redirect("/welcome"));

    // Bundled assets
    app.get(ASSET_ROUTE, async (c) => {
      const file = await this.file(`/${c.req.param("file")}`);
      if (!file) {
        throw new HttpError(
          404,
          "not_found",
          "There's nothing at this address.",
        );
      }
      return new Response(file.body, {
        headers: {
          "content-type": file.type,
          "cache-control": this.options.development ? "no-cache" : IMMUTABLE,
        },
      });
    });

    return app;
  }

  /** Stops the private bundle server. */
  stop(): void {
    this.internal?.stop(true);
    this.internal = undefined;
  }

  /** A file from the bundle, or `null` when there's no such file. Cached outside development. */
  private file(path: string): Promise<BundledFile | null> {
    if (this.options.development) return this.load(path);

    // Keep hits; forget misses so made-up names can't fill the cache
    let pending = this.cache.get(path);
    if (!pending) {
      pending = this.load(path);
      this.cache.set(path, pending);
      const forget = () => this.cache.delete(path);
      pending.then((file) => file ?? forget(), forget);
    }
    return pending;
  }

  /** Fetches one file from the private bundle server. */
  private async load(path: string): Promise<BundledFile | null> {
    const response = await fetch(new URL(path, this.server().url));
    if (!response.ok) return null;
    return {
      body: new Uint8Array(await response.arrayBuffer()),
      type: response.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  /** Starts the private bundle server on first use. It never keeps the process alive by itself. */
  private server(): Server<undefined> {
    if (!this.internal) {
      this.internal = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        // No hot reloading: it would inject an inline script and a WebSocket the CSP doesn't allow
        development: this.options.development ? { hmr: false } : false,
        routes: { "/": page },
        fetch: () => new Response(null, { status: 404 }),
      });
      this.internal.unref();
    }
    return this.internal;
  }
}

/** The error when the bundle can't be served, which only happens if the build is broken. */
function pageUnavailable(): HttpError {
  return new HttpError(
    503,
    "pages_unavailable",
    "This page isn't available right now. Try again in a minute, and if it keeps happening, contact the server's admin.",
  );
}
