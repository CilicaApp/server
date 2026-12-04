import type { HTMLBundle, Server } from "bun";
import type { DevReload } from "../http/dev-reload.ts";
import { HttpError } from "../http/errors.ts";

// ---------- Headers ---------- //

/**
 * Content-Security-Policy for every page the server renders in a browser (the account pages and
 * the admin dashboard). Everything comes from this origin: no inline scripts or styles, no
 * third-party requests, no framing (so nobody can overlay a button), and forms and `<base>` can't
 * be pointed elsewhere.
 */
export const PAGE_CSP = [
  "default-src 'none'",
  // OPAQUE passwords run as WebAssembly in the page; this allows compiling it, not `eval`
  "script-src 'self' 'wasm-unsafe-eval'",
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
export const ASSET_ROUTE =
  "/:file{[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*\\.(?:js|css|woff2|svg|png|map)}";

// ---------- Bundle ---------- //

/** One bundled file, ready to serve. */
interface BundledFile {
  body: Uint8Array<ArrayBuffer>;
  type: string;
}

/**
 * Serves one browser app bundled by Bun's HTML import: its document and its content-hashed assets.
 *
 * Bun serves HTML imports only through `Bun.serve` routes, which can't carry custom headers, so
 * the bundle lives on a private server bound to 127.0.0.1 and this class relays its files. That
 * gives the document its own CSP and `no-store`. Bun always links assets from the root (`/chunk-…`),
 * so an app served under another path (`/admin`) has those links rewritten to sit under it.
 *
 * In production each file is fetched once and kept in memory; in development the bundle is
 * rebuilt on every load and the document loads `DevReload`'s script, so edits show up by
 * themselves.
 */
export class HtmlBundle {
  private internal: Server<undefined> | undefined;
  private readonly cache = new Map<string, Promise<BundledFile | null>>();

  constructor(
    private readonly page: HTMLBundle,
    private readonly options: {
      development: boolean;
      /** Path the app and its assets are served under, without a trailing slash. Empty for the root. */
      base: string;
      /** Development: the live reload whose script the document loads. */
      reload?: DevReload;
    },
  ) {}

  /** The app's document with strict headers. Every client-side route gets the same one. */
  async document(): Promise<Response> {
    const file = await this.file("/");
    if (!file) throw pageUnavailable();

    // In development the page also loads the live reload script
    const reload = this.options.reload;
    const body = reload
      ? reload.inject(new TextDecoder().decode(file.body))
      : file.body;
    return new Response(body, {
      headers: {
        "content-type": file.type,
        "content-security-policy": PAGE_CSP,
        "cache-control": "no-store",
        "x-frame-options": "DENY",
      },
    });
  }

  /** One bundled asset by its file name, or a 404. */
  async asset(name: string): Promise<Response> {
    const file = await this.file(`/${name}`);
    if (!file) {
      throw new HttpError(404, "not_found", "There's nothing at this address.");
    }
    return new Response(file.body, {
      headers: {
        "content-type": file.type,
        "cache-control": this.options.development ? "no-cache" : IMMUTABLE,
      },
    });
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

  /** Fetches one file from the private bundle server, moving the document's links under `base`. */
  private async load(path: string): Promise<BundledFile | null> {
    const response = await fetch(new URL(path, this.server().url));
    if (!response.ok) return null;
    const type =
      response.headers.get("content-type") ?? "application/octet-stream";

    // Only the document links to assets; scripts and styles carry no root-relative links
    if (path === "/" && this.options.base) {
      const html = (await response.text()).replace(
        /(\s(?:src|href)=")\/(?!\/)/g,
        `$1${this.options.base}/`,
      );
      return { body: new TextEncoder().encode(html), type };
    }
    return { body: new Uint8Array(await response.arrayBuffer()), type };
  }

  /** Starts the private bundle server on first use. It never keeps the process alive by itself. */
  private server(): Server<undefined> {
    if (!this.internal) {
      this.internal = Bun.serve({
        // Under `bun --hot`, servers with the same id are reloaded in place, and the generated id
        // comes from this line, so every bundle would share one server and the last page loaded
        // would win (`/admin` serving the account pages). Each app gets its own id instead
        id: `html-bundle:${this.options.base || "/"}`,
        hostname: "127.0.0.1",
        port: 0,
        // No hot reloading: it would inject an inline script and a WebSocket the CSP doesn't allow.
        // Live reload (`DevReload`) reloads the page instead
        development: this.options.development ? { hmr: false } : false,
        routes: { "/": this.page },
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
