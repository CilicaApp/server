import { Hono } from "hono";
import type { DevReload } from "../http/dev-reload.ts";
import type { AppEnv } from "../http/app.ts";
import { ASSET_ROUTE, HtmlBundle } from "./bundle.ts";
import page from "./client/index.html";
import { PAGE_PATHS } from "./paths.ts";

export { PAGE_CSP } from "./bundle.ts";

/**
 * Serves the account pages people see in a browser: sign in, create account, device approval,
 * password reset and welcome (one small React app in `client/`, bundled by Bun's HTML import and
 * relayed with strict headers by `HtmlBundle`).
 */
export class WebPages {
  private readonly bundle: HtmlBundle;

  constructor(options: { development: boolean; reload?: DevReload }) {
    this.bundle = new HtmlBundle(page, { ...options, base: "" });
  }

  /** The public routes: every page path, plus the bundled scripts, styles and fonts. */
  routes(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();

    // Every page is the same document; the browser code picks the view from the path
    for (const path of PAGE_PATHS) app.get(path, () => this.bundle.document());

    // The server's address in a browser leads somewhere useful
    app.get("/", (c) => c.redirect("/welcome"));

    // Bundled assets
    app.get(ASSET_ROUTE, (c) => this.bundle.asset(c.req.param("file")));

    return app;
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
