import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { ClientAddress } from "../http/client-ip.ts";
import { HttpError } from "../http/errors.ts";
import type { AppEnv } from "../http/app.ts";
import { requireSession } from "../http/session.ts";
import {
  b64,
  type DeviceEnv,
  enc,
  parse,
  requireDevice,
} from "../keys/routes.ts";
import type { Services } from "../services.ts";
import { type ActorEnv, requireActor } from "./actor.ts";

// ---------- Schemas ---------- //

const uuid = z.uuid();

const grantSchema = z.object({
  userId: z.string().min(1).max(100),
  role: z.number().int(),
  wrapped: b64,
  signature: b64,
});

/**
 * The owner's statement that they added someone (`MemberStatement`): which of their devices
 * signed it, when, and the 64-byte Ed25519 signature.
 */
const addedSchema = z.object({
  deviceId: uuid.transform((id) => id.toLowerCase()),
  atMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  signature: b64,
});

const rotationSchema = z.object({
  epoch: z.number().int().min(1),
  grants: z.array(grantSchema).min(1).max(200),
  wrappedPrevious: b64,
  link: z.object({ wrap: b64, sealedSecret: b64 }).optional(),
});

/** A path id, checked to be a UUID. */
function pathId(c: Context, name: string): string {
  const parsed = uuid.safeParse(c.req.param(name));
  if (!parsed.success) throw HttpError.badRequest("That address isn't valid.");
  return parsed.data.toLowerCase();
}

/** Bytes fields of a JSON object as base64url, everything else as it is. */
function bytesAsText<T>(value: T): unknown {
  if (value instanceof Uint8Array) return enc(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(bytesAsText);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, bytesAsText(inner)]),
    );
  return value;
}

// ---------- Shares ---------- //

/**
 * Shared notes for the signed-in account's devices (`/api/v1/shares`). Everything is ids, roles,
 * public keys, signatures and sealed keys; the note itself syncs through `/api/v1/sync` in its
 * own space. See `docs/sync/server-api.md` in the app repository.
 */
export function shareRoutes(services: Services): Hono<AppEnv> {
  const sharing = services.sharing;
  const routes = new Hono<DeviceEnv>();
  routes.use("*", requireSession(services.auth));
  routes.use("*", requireDevice(services));
  const me = (c: Context<DeviceEnv>) => c.get("user").id;

  // Start sharing, and what's shared with me
  routes.post("/", async (c) => {
    const body = await parse(
      z.object({
        spaceId: uuid,
        grant: z.object({ wrapped: b64, signature: b64 }),
      }),
      c.req.raw,
    );
    await sharing.create(me(c), c.get("deviceId"), {
      spaceId: body.spaceId.toLowerCase(),
      grant: body.grant,
    });
    return c.json({ spaceId: body.spaceId.toLowerCase() }, 201);
  });
  routes.get("/", async (c) => c.json(bytesAsText(await sharing.list(me(c)))));
  routes.get("/pending", async (c) =>
    c.json(bytesAsText(await sharing.pending(me(c)))),
  );

  // People in my organisations to share with, as I type
  routes.get("/people", async (c) =>
    c.json({
      people: await sharing.searchPeople(me(c), c.req.query("q") ?? ""),
    }),
  );

  // One shared note: its roster, stopping, its key chain
  routes.get("/:space", async (c) =>
    c.json(
      bytesAsText(await sharing.roster({ userId: me(c) }, pathId(c, "space"))),
    ),
  );
  routes.delete("/:space", async (c) => {
    await sharing.stop(me(c), pathId(c, "space"));
    return c.body(null, 204);
  });
  routes.post("/:space/rotate", async (c) => {
    const body = await parse(rotationSchema, c.req.raw);
    await sharing.rotate(me(c), c.get("deviceId"), pathId(c, "space"), body);
    return c.json({ ok: true });
  });
  routes.post("/:space/owner", async (c) => {
    const body = await parse(
      rotationSchema.extend({ userId: z.string().min(1).max(100) }),
      c.req.raw,
    );
    await sharing.transfer(me(c), c.get("deviceId"), pathId(c, "space"), body);
    return c.json({ ok: true });
  });

  // People
  routes.post("/:space/people", async (c) => {
    const body = await parse(
      z.object({
        email: z.email().max(254),
        role: z.number().int(),
        invite: z.boolean().optional(),
        // Required; checked by the service so a client without it gets a message for people
        added: addedSchema.optional(),
      }),
      c.req.raw,
    );
    const added = await sharing.addPerson(me(c), pathId(c, "space"), body);
    // Nothing was created when there's no account to add
    return c.json(bytesAsText(added), "noAccount" in added ? 200 : 201);
  });
  routes.post("/:space/people/:user/grant", async (c) => {
    const body = await parse(
      grantSchema.extend({ epoch: z.number().int().min(0) }),
      c.req.raw,
    );
    if (body.userId !== c.req.param("user"))
      throw HttpError.badRequest("That key is for someone else.");
    await sharing.grant(me(c), c.get("deviceId"), pathId(c, "space"), body);
    return c.json({ ok: true });
  });
  // A new role: with the key again for someone who holds it, or a statement for someone waiting
  routes.put("/:space/people/:user", async (c) => {
    const body = await parse(
      z.object({
        userId: z.string().min(1).max(100),
        role: z.number().int(),
        epoch: z.number().int().min(0).optional(),
        wrapped: b64.optional(),
        signature: b64.optional(),
        added: addedSchema.optional(),
      }),
      c.req.raw,
    );
    if (body.userId !== c.req.param("user"))
      throw HttpError.badRequest("That key is for someone else.");
    const { epoch, wrapped, signature, ...change } = body;
    const grant =
      epoch !== undefined && wrapped && signature
        ? { userId: body.userId, role: body.role, epoch, wrapped, signature }
        : undefined;
    if (!grant && (epoch !== undefined || wrapped || signature))
      throw HttpError.badRequest(
        "Send the key with its epoch, wrapped key and signature together.",
      );
    await sharing.setRole(me(c), c.get("deviceId"), pathId(c, "space"), {
      ...change,
      grant,
    });
    return c.json({ ok: true });
  });
  routes.delete("/:space/people/:user", async (c) => {
    await sharing.removePerson(me(c), pathId(c, "space"), c.req.param("user"));
    return c.body(null, 204);
  });
  routes.delete("/:space/invites/:invite", async (c) => {
    await sharing.cancelInvite(me(c), pathId(c, "space"), pathId(c, "invite"));
    return c.body(null, 204);
  });

  // The link
  routes.post("/:space/link", async (c) => {
    const body = await parse(
      z.object({
        id: uuid,
        role: z.number().int(),
        certificate: b64,
        wrap: b64,
        sealedSecret: b64,
        epoch: z.number().int().min(0),
      }),
      c.req.raw,
    );
    await sharing.createLink(me(c), c.get("deviceId"), pathId(c, "space"), {
      ...body,
      id: body.id.toLowerCase(),
    });
    return c.json({ ok: true }, 201);
  });
  routes.put("/:space/link", async (c) => {
    const body = await parse(
      z.object({ role: z.number().int(), certificate: b64 }),
      c.req.raw,
    );
    await sharing.setLinkRole(
      me(c),
      c.get("deviceId"),
      pathId(c, "space"),
      body,
    );
    return c.json({ ok: true });
  });
  routes.delete("/:space/link", async (c) => {
    const spaceId = pathId(c, "space");
    const shared = await sharing.sharedSpace(spaceId);
    if (shared.ownerId !== me(c)) throw HttpError.notFound();
    await sharing.disableLink(spaceId, "owner", { type: "user", id: me(c) });
    return c.body(null, 204);
  });

  return routes as unknown as Hono<AppEnv>;
}

// ---------- Links ---------- //

/**
 * Opening a shared link without an account (`/api/v1/links`): what the link is, proving it with
 * a signed challenge to get a session, then the roster and key chain through that session. Notes
 * themselves sync through `/api/v1/sync` with the session token.
 */
export function linkRoutes(services: Services): Hono<AppEnv> {
  const links = services.links;
  const routes = new Hono<ActorEnv>();
  const addresses = ClientAddress.fromConfig(services.config);
  const ip = (c: Context) => addresses.of(c) ?? "unknown";

  // Public: what the link is, a challenge, a session
  routes.get("/:link", async (c) =>
    c.json(await links.info(pathId(c, "link"))),
  );
  routes.post("/:link/challenge", async (c) =>
    c.json({ challenge: enc(links.challenge(pathId(c, "link"))) }),
  );
  routes.post("/:link/session", async (c) => {
    const body = await parse(
      z.object({
        challenge: b64,
        signature: b64,
        guest: z.object({ id: uuid, signPk: b64, certificate: b64 }).optional(),
      }),
      c.req.raw,
    );
    const session = await links.open(pathId(c, "link"), body, ip(c));
    return c.json(bytesAsText(session), 201);
  });
  // With a session: who may write (to check signatures), and the key chain
  const withSession = requireActor(services);
  routes.get("/:link/roster", withSession, async (c) => {
    const actor = c.get("actor");
    if (actor.link?.id !== pathId(c, "link")) throw HttpError.notFound();
    return c.json(
      bytesAsText(
        await services.sharing.roster(
          { linkId: actor.link.id },
          actor.link.spaceId,
        ),
      ),
    );
  });
  routes.get("/:link/chain", withSession, async (c) => {
    const actor = c.get("actor");
    if (actor.link?.id !== pathId(c, "link")) throw HttpError.notFound();
    return c.json(
      bytesAsText({ chain: await services.sharing.chain(actor.link.spaceId) }),
    );
  });
  return routes as unknown as Hono<AppEnv>;
}
