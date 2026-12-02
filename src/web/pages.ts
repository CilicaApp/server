import { Hono } from "hono";
import type { AppEnv } from "../http/app.ts";
import type { DevReload } from "../http/dev-reload.ts";
import { ASSET_ROUTE, HtmlBundle } from "./bundle.ts";
import page from "./client/index.html";
import { PAGE_PATHS } from "./paths.ts";

export { PAGE_CSP } from "./bundle.ts";

/**
 * Serves the account pages people see in a browser: sign in, create account, device approval,
 * password reset, where emailed links land, and "get the app" (one small React app in `client/`,
 * bundled by Bun's HTML import and relayed with strict headers by `HtmlBundle`).
 */
export class WebPages {
  private readonly bundle: HtmlBundle;
  private readonly setupUrl: (() => Promise<string | null>) | undefined;
  private readonly home: ((headers: Headers) => Promise<string>) | undefined;
  /** Set once setup is done, so the root stops asking. An owner, once made, stays. */
  private setupDone = false;

  constructor(options: {
    development: boolean;
    reload?: DevReload;
    /** Where first-run setup is while the server has no owner, or `null` once it has one. */
    setupUrl?: () => Promise<string | null>;
    /** Where `/` leads someone once setup is done (`Home.destination`). Sign in without one. */
    home?: (headers: Headers) => Promise<string>;
  }) {
    const { setupUrl, home, ...bundle } = options;
    this.bundle = new HtmlBundle(page, { ...bundle, base: "" });
    this.setupUrl = setupUrl;
    this.home = home;
  }

  /** The public routes: every page path, plus the bundled scripts, styles and fonts. */
  routes(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();

    // Every page is the same document; the browser code picks the view from the path
    for (const path of PAGE_PATHS) app.get(path, () => this.bundle.document());

    // The server's address in a browser leads somewhere useful: setup on a fresh server, else
    // sign in, the web editor or the desktop app, depending on who's asking
    app.get("/", async (c) => {
      const setup = await this.pendingSetup();
      if (setup) return c.redirect(setup);
      return c.redirect(
        this.home ? await this.home(c.req.raw.headers) : "/signin",
      );
    });

    // Bundled assets
    app.get(ASSET_ROUTE, (c) => this.bundle.asset(c.req.param("file")));

    return app;
  }

  /** Where first-run setup is while it's still needed; `null` once the server has an owner. */
  private async pendingSetup(): Promise<string | null> {
    if (!this.setupUrl || this.setupDone) return null;
    const url = await this.setupUrl();
    if (url === null) this.setupDone = true;
    return url;
  }

  /** The pages' document, for other routes that explain something in a browser (`/app`). */
  document(): Promise<Response> {
    return this.bundle.document();
  }

  /** Stops the private bundle server. */
  stop(): void {
    this.bundle.stop();
  }
}
