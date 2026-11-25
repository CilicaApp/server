import { Hono } from "hono";
import type { AppEnv } from "../http/app.ts";
import { requireSession } from "../http/session.ts";
import { type DeviceEnv, requireDevice } from "../keys/routes.ts";
import type { Services } from "../services.ts";

/**
 * `POST /api/v1/realtime/ticket`: a one-minute ticket a registered device uses to open its
 * WebSocket at `/api/v1/realtime?ticket=…`.
 */
export function realtimeRoutes(services: Services): Hono<AppEnv> {
  const routes = new Hono<DeviceEnv>();
  routes.use("*", requireSession(services.auth));
  routes.use("*", requireDevice(services));
  routes.post("/ticket", (c) =>
    c.json({
      ticket: services.realtime.ticket(c.get("user").id, c.get("deviceId")),
    }),
  );
  return routes as unknown as Hono<AppEnv>;
}
