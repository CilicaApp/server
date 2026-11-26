import { Hono } from "hono";
import { requireSession, type SessionEnv } from "../http/session.ts";
import type { Services } from "../services.ts";

/**
 * Routes about the signed-in person's own account (`/api/v1/me`). The app reads this after
 * signing in, and again when it's told entitlements changed, to build its Account page and
 * decide which server-backed options to show.
 */
export function accountRoutes(services: Services): Hono<SessionEnv> {
  const routes = new Hono<SessionEnv>();
  routes.use(requireSession(services.auth));

  // Who I am, what I can use, and what I've used this month
  routes.get("/me", async (c) => {
    const user = c.get("user");
    return c.json({
      account: {
        id: user.id,
        email: user.email,
        name: user.name,
        emailVerified: user.emailVerified,
      },
      entitlements: await services.entitlements.forUser(user.id),
      usage: {
        ...(await services.metering.summary(user.id)),
        storageBytes: await services.sync.storageUsed(user.id),
      },
    });
  });

  return routes;
}
