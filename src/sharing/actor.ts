import { createMiddleware } from "hono/factory";
import { HttpError } from "../http/errors.ts";
import type { AppEnv } from "../http/app.ts";
import { requireSession } from "../http/session.ts";
import { requireDevice } from "../keys/routes.ts";
import type { Services } from "../services.ts";
import type { SyncActor } from "../sync/sync.ts";
import type { WebEditorScope } from "../web-editor/access.ts";
import { LINK_TOKEN_PREFIX } from "./links.ts";

/** Request variables after `requireActor`. `sessionId` is set for a device, not a link session. */
export interface ActorEnv extends AppEnv {
  Variables: AppEnv["Variables"] & { actor: SyncActor; sessionId?: string };
}

/**
 * Accepts either a registered device of a signed-in account (bearer token or cookie, and
 * `X-Cilica-Device`), or a link session (`Authorization: Bearer cilica-link.…`). A link session
 * only counts while its link is on and the server offers links; its access is the link's.
 */
export function requireActor(services: Services) {
  const session = requireSession(services.auth);
  const device = requireDevice(services);
  return createMiddleware<ActorEnv>(async (c, next) => {
    // Someone using a shared link
    const header = c.req.header("authorization") ?? "";
    if (header.startsWith(`Bearer ${LINK_TOKEN_PREFIX}`)) {
      const held = services.links.read(header.slice("Bearer ".length));
      if (!held)
        throw HttpError.unauthorized(
          "This link's session ended. Open the link again.",
        );
      const link = await services.links.active(held.linkId);
      if (!link)
        throw HttpError.forbidden(
          "This link was turned off. Ask whoever shared it for a new one.",
        );
      c.set("actor", {
        userId: null,
        deviceId: held.actorId,
        link: {
          id: link.id,
          spaceId: link.spaceId,
          role: link.role,
          guest: held.guest,
        },
      });
      return next();
    }

    // A device of a signed-in account
    const vars = c as unknown as {
      get(name: "user"): { id: string };
      get(name: "deviceId"): string;
      get(name: "webScope"): WebEditorScope | undefined;
    };
    await session(c as never, async () => {
      await device(c as never, async () => {
        c.set("actor", {
          userId: vars.get("user").id,
          deviceId: vars.get("deviceId"),
          webScope: vars.get("webScope"),
        });
        await next();
      });
    });
  });
}
