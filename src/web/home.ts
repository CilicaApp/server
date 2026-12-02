import { Hono } from "hono";
import { ADMIN_BASE } from "../admin/pages.ts";
import { ADMIN_ROLES, type AdminRole } from "../auth/roles.ts";
import type { AppEnv } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import type { Services } from "../services.ts";

/**
 * Where the server's address leads someone in a browser, and what the "get the app" page needs.
 * Signed out: sign in. Signed in: the web editor when it's open to them, otherwise a page that
 * points to the desktop app (and admins to the dashboard).
 */
export class Home {
  constructor(private readonly services: Services) {}

  /** The path `/` redirects to for whoever sent these headers. */
  async destination(headers: Headers): Promise<string> {
    const session = await this.services.auth.api.getSession({ headers });
    if (!session) return "/signin";
    const { state } = await this.services.webEditor.access(session.user.id);
    return state === "ready" ? "/app" : "/get-the-app";
  }

  /** `GET /api/v1/home`: where the signed-in person's dashboard is, if they're an admin. */
  routes(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();
    app.get("/api/v1/home", async (c) => {
      const session = await this.services.auth.api.getSession({
        headers: c.req.raw.headers,
      });
      if (!session) throw HttpError.unauthorized();
      return c.json({ dashboardUrl: this.dashboardUrl(session.user.role) });
    });
    return app;
  }

  /** The dashboard's address for an admin role, or `null` for everyone else or when it's off. */
  private dashboardUrl(role: string | null | undefined): string | null {
    const origin = this.services.config.adminOrigin;
    if (!origin || !ADMIN_ROLES.includes(role as AdminRole)) return null;
    return new URL(ADMIN_BASE, origin).href;
  }
}
