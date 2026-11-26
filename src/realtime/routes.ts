import { Hono } from "hono";
import type { AppEnv } from "../http/app.ts";
import { type ActorEnv, requireActor } from "../sharing/actor.ts";
import type { Services } from "../services.ts";

/**
 * `POST /api/v1/realtime/ticket`: a one-minute ticket a registered device, or a link session,
 * uses to open its WebSocket at `/api/v1/realtime?ticket=…`.
 */
export function realtimeRoutes(services: Services): Hono<AppEnv> {
  const routes = new Hono<ActorEnv>();
  routes.use("*", requireActor(services));
  routes.post("/ticket", (c) =>
    c.json({ ticket: services.realtime.ticket(c.get("actor")) }),
  );
  return routes as unknown as Hono<AppEnv>;
}
