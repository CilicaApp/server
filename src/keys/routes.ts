import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { HttpError } from "../http/errors.ts";
import { requireSession, type SessionEnv } from "../http/session.ts";
import type { Services } from "../services.ts";
import {
  assertReachesPersonal,
  reachesPersonal,
  type WebEditorScope,
} from "../web-editor/access.ts";
import type { Keys } from "./keys.ts";

// ---------- Encoding ---------- //

/** Bytes travel as unpadded base64url strings in JSON. */
export const b64 = z
  .string()
  .max(8192)
  .regex(/^[A-Za-z0-9_-]*$/, "must be base64url")
  .transform((value) => new Uint8Array(Buffer.from(value, "base64url")));

/** Encodes bytes for a JSON response. */
export const enc = (value: Uint8Array) =>
  Buffer.from(value).toString("base64url");

const uuid = z.uuid();

const deviceSchema = z.object({
  id: uuid,
  name: z.string().trim().min(1).max(80),
  platform: z.enum(["macos", "windows", "linux", "web", "ios", "android"]),
  signPk: b64,
  encPk: b64,
});

const certifiedDeviceSchema = deviceSchema.extend({
  certificate: b64,
  certifiedAtMs: z.number().int().positive(),
});

const grantSchema = z.object({
  userId: z.string().min(1),
  role: z.number().int(),
  wrapped: b64,
  signature: b64,
});

/** Refuses to register a browser unless the web editor is open to this person. */
async function allowPlatform(
  services: Services,
  userId: string,
  platform: string,
): Promise<void> {
  if (platform === "web") await services.webEditor.require(userId);
}

/** Parses a JSON body or throws a 400 that says which field is wrong. */
export async function parse<T extends z.ZodType>(
  schema: T,
  request: Request,
): Promise<z.output<T>> {
  const result = schema.safeParse(await request.json().catch(() => undefined));
  if (!result.success) {
    const issue = result.error.issues[0];
    throw HttpError.badRequest(
      `${issue?.path.join(".") || "The request"}: ${issue?.message ?? "isn't valid"}.`,
    );
  }
  return result.data;
}

// ---------- Device middleware ---------- //

/** Request variables after `requireDevice`. */
export interface DeviceEnv extends SessionEnv {
  Variables: SessionEnv["Variables"] & {
    deviceId: string;
    /** For a browser, how much of the web editor its plan opens; unset for other devices. */
    webScope?: WebEditorScope;
  };
}

/**
 * Requires the request to come from a registered device of the signed-in account, named in the
 * `X-Cilica-Device` header and bound to this session.
 */
export function requireDevice(services: Services) {
  return createMiddleware<DeviceEnv>(async (c, next) => {
    const deviceId = c.req.header("x-cilica-device");
    if (!deviceId || !uuid.safeParse(deviceId).success)
      throw HttpError.forbidden(
        "This device isn't set up for this account yet.",
      );
    const found = await services.keys.deviceForSession(
      c.get("user").id,
      deviceId,
      c.get("sessionId"),
    );
    if (!found)
      throw HttpError.forbidden(
        "This device isn't set up for this account, or was removed. Sign in again on it.",
      );
    // A browser only works while the web editor is on and the plan includes it, and only for
    // what the plan opens to it
    if (found.platform === "web")
      c.set("webScope", await services.webEditor.require(c.get("user").id));
    c.set("deviceId", deviceId);
    await next();
  });
}

/**
 * Refuses a browser whose plan opens only what's shared with it, for routes that reach the
 * account's own notes. Goes after `requireDevice`.
 */
export const requirePersonal = createMiddleware<DeviceEnv>(async (c, next) => {
  assertReachesPersonal(c.get("webScope"));
  await next();
});

// ---------- Routes ---------- //

/**
 * Keys, devices and spaces for the signed-in account (phase 2). Everything here is public keys,
 * signatures and sealed values the server can't open.
 */
export function keyRoutes(services: Services): Hono<SessionEnv> {
  const routes = new Hono<SessionEnv>();
  const keys = services.keys;
  routes.use(requireSession(services.auth));
  const device = requireDevice(services);

  // The account's key state
  routes.get("/keys", async (c) =>
    c.json(keyDirectoryJson(await keys.status(c.get("user").id))),
  );

  // First device sets up encryption
  routes.post("/keys", async (c) => {
    const body = await parse(
      z.object({
        signPk: b64,
        encPk: b64,
        recoveryWrap: b64,
        recoveryVersion: z.number().int().optional(),
        device: certifiedDeviceSchema,
        personalSpace: z.object({
          id: uuid,
          grant: z.object({ wrapped: b64, signature: b64 }),
        }),
      }),
      c.req.raw,
    );
    await allowPlatform(services, c.get("user").id, body.device.platform);
    await keys.initialize(c.get("user").id, c.get("sessionId"), body);
    return c.json({ ok: true }, 201);
  });

  // Recovery: fetch the wrap, then register as a recovered device
  routes.get("/keys/recovery", async (c) =>
    c.json({ wrapped: enc(await keys.recovery(c.get("user").id)) }),
  );
  routes.put("/keys/recovery", device, async (c) => {
    const body = await parse(
      z.object({ wrapped: b64, version: z.number().int().optional() }),
      c.req.raw,
    );
    await keys.replaceRecovery(
      c.get("user").id,
      c.get("deviceId"),
      body.wrapped,
      body.version,
    );
    return c.json({ ok: true });
  });

  // Starting over, for someone who lost every way to unlock: where they stand, then the reset
  routes.get("/keys/start-over", async (c) => {
    const check = await services.keyReset.check(
      c.get("user").id,
      c.get("signedInAt"),
    );
    return c.json({ email: c.get("user").email, ...check });
  });
  routes.post("/keys/start-over", async (c) => {
    const body = await parse(
      z.object({ confirm: z.string().max(40) }),
      c.req.raw,
    );
    await services.keyReset.startOver(
      c.get("user").id,
      c.get("sessionId"),
      c.get("signedInAt"),
      body.confirm,
    );
    return c.json({ ok: true });
  });

  // Moving the account to new keys after a device was removed, and collecting them elsewhere
  routes.post("/keys/rotate", device, requirePersonal, async (c) => {
    const body = await parse(
      z.object({
        statement: b64,
        devices: z
          .array(
            z.object({
              id: uuid,
              certificate: b64,
              certifiedAtMs: z.number().int().positive(),
            }),
          )
          .min(1)
          .max(200),
        handoffs: z.array(z.object({ deviceId: uuid, sealed: b64 })).max(200),
        recoveryWrap: b64.nullable(),
        // Older clients don't send it; every passkey then stops unlocking
        passkeys: z
          .array(
            z.object({ id: z.string().min(1), certificate: b64, wrap: b64 }),
          )
          .max(100)
          .default([]),
        // Required while the password unlocks the account (crypto.md §20)
        password: z.object({ certificate: b64, wrap: b64 }).optional(),
        personalSpace: z.object({
          epoch: z.number().int().min(1),
          grant: z.object({ wrapped: b64, signature: b64 }),
          wrappedPrevious: b64,
        }),
      }),
      c.req.raw,
    );
    const userId = c.get("user").id;
    const result = await keys.rotateAccount(userId, c.get("deviceId"), body);
    await services.sharing.afterAccountRotation(userId);
    return c.json(result);
  });
  routes.get("/keys/handoff", device, async (c) => {
    const handoff = await keys.handoff(c.get("user").id, c.get("deviceId"));
    return c.json({
      handoff: handoff
        ? { generation: handoff.generation, sealed: enc(handoff.sealed) }
        : null,
    });
  });
  routes.delete("/keys/handoff/:generation", device, async (c) => {
    const generation = Number(c.req.param("generation"));
    if (!Number.isSafeInteger(generation) || generation < 0)
      throw HttpError.badRequest("That generation isn't valid.");
    await keys.collectedHandoff(
      c.get("user").id,
      c.get("deviceId"),
      generation,
    );
    return c.body(null, 204);
  });

  // Passkeys that unlock the account (crypto.md §11). A session is enough: a browser adding a
  // passkey for the app holds the keys without being a device
  const passkeys = services.passkeys;
  routes.get("/keys/passkeys", async (c) => {
    const rows = await passkeys.list(c.get("user").id);
    return c.json({
      passkeys: rows.map((row) => ({
        ...row,
        unlock: row.unlock
          ? {
              ...row.unlock,
              publicKey: enc(row.unlock.publicKey),
              certificate: enc(row.unlock.certificate),
            }
          : null,
      })),
    });
  });
  routes.get("/keys/passkeys/wrap", async (c) => {
    const credentialId = c.req.query("credentialId");
    if (!credentialId || credentialId.length > 1024)
      throw HttpError.badRequest("Say which passkey with `credentialId`.");
    const row = await passkeys.wrapFor(c.get("user").id, credentialId);
    return c.json({
      passkeyId: row.passkeyId,
      wrap: enc(row.wrap),
      generation: row.generation,
    });
  });
  routes.put("/keys/passkeys/:id", async (c) => {
    const body = await parse(
      z.object({ certificate: b64, wrap: b64 }),
      c.req.raw,
    );
    await passkeys.allow(c.get("user").id, c.req.param("id"), body);
    return c.json({ ok: true });
  });
  routes.delete("/keys/passkeys/:id", async (c) => {
    await passkeys.remove(c.get("user").id, c.req.param("id"));
    return c.body(null, 204);
  });

  // The password unlocking the account (crypto.md §20). A session is enough to read it, as for
  // passkeys: only someone who knows the password can open it. Setting it needs a certificate from
  // the account key, and carries the password's endorsement of the keys, which only clients check.
  // There is no turning it off; a device removes one only when its certificate doesn't verify,
  // before it rotates
  const password = services.passwordUnlock;
  routes.get("/keys/password", async (c) => {
    const row = await password.get(c.get("user").id);
    return c.json({
      publicKey: enc(row.publicKey),
      certificate: enc(row.certificate),
      wrap: enc(row.wrap),
      generation: row.generation,
      endorsement: row.endorsement && {
        generation: row.endorsement.generation,
        signature: enc(row.endorsement.signature),
      },
    });
  });
  routes.put("/keys/password", async (c) => {
    const body = await parse(
      z.object({
        certificate: b64,
        wrap: b64,
        endorsement: z
          .object({
            generation: z.number().int().nonnegative(),
            signature: b64,
          })
          .optional(),
      }),
      c.req.raw,
    );
    await password.set(c.get("user").id, body);
    return c.body(null, 204);
  });
  routes.delete("/keys/password", device, async (c) => {
    await password.remove(c.get("user").id, "unverified", true);
    return c.body(null, 204);
  });

  // Key relays between the app and a browser on the same computer (crypto.md §18)
  const relays = services.relays;
  const relayId = (id: string) => {
    if (!uuid.safeParse(id).success)
      throw HttpError.notFound(
        "This handoff has ended or expired. Start again from the Cilica app.",
      );
    return id;
  };
  routes.post("/keys/relays", async (c) => {
    const body = await parse(z.object({ sealed: b64.optional() }), c.req.raw);
    const relay = await relays.create(c.get("user").id, body.sealed ?? null);
    return c.json(relay, 201);
  });
  routes.put("/keys/relays/:id", async (c) => {
    const body = await parse(z.object({ sealed: b64 }), c.req.raw);
    await relays.fill(
      c.get("user").id,
      relayId(c.req.param("id")),
      body.sealed,
    );
    return c.json({ ok: true });
  });
  routes.get("/keys/relays/:id", async (c) => {
    const relay = await relays.get(
      c.get("user").id,
      relayId(c.req.param("id")),
    );
    return c.json({
      sealed: relay.sealed ? enc(relay.sealed) : null,
      expiresAt: relay.expiresAt,
    });
  });
  routes.delete("/keys/relays/:id", async (c) => {
    const id = c.req.param("id");
    if (uuid.safeParse(id).success) await relays.end(c.get("user").id, id);
    return c.body(null, 204);
  });

  routes.post("/devices/recovered", async (c) => {
    const device = await parse(certifiedDeviceSchema, c.req.raw);
    await allowPlatform(services, c.get("user").id, device.platform);
    await keys.registerRecovered(c.get("user").id, c.get("sessionId"), device);
    return c.json({ ok: true }, 201);
  });

  // Whether this device is bound to this session: 403 means it must rebind first
  routes.get("/devices/current", device, (c) =>
    c.json({ id: c.get("deviceId") }),
  );

  // A device that signed in again re-attaches itself to its new session
  routes.post("/devices/:id/challenge", async (c) =>
    c.json({
      challenge: enc(
        keys.rebindChallenge(c.req.param("id"), c.get("sessionId")),
      ),
    }),
  );
  routes.post("/devices/:id/rebind", async (c) => {
    const body = await parse(
      z.object({ challenge: b64, signature: b64 }),
      c.req.raw,
    );
    await keys.rebind(
      c.get("user").id,
      c.get("sessionId"),
      c.req.param("id"),
      body.challenge,
      body.signature,
    );
    return c.json({ ok: true });
  });

  // Removing a device, with this device's signed statement that it did (crypto.md §21)
  routes.delete("/devices/:id", device, async (c) => {
    const id = c.req.param("id");
    if (!uuid.safeParse(id).success)
      throw HttpError.notFound("That device isn't on this account.");
    const body = await parse(
      z.object({ atMs: z.number().int().positive(), signature: b64 }),
      c.req.raw,
    );
    await keys.revoke(c.get("user").id, c.get("deviceId"), id, body);
    await services.realtime.revoke({ deviceId: id });
    return c.json({ ok: true });
  });

  // Spaces and their keys. A browser that opens only what's shared with it never sees the
  // personal space's keys
  routes.get("/spaces", device, async (c) => {
    const spaces = await keys.spaces(c.get("user").id);
    return c.json({
      spaces: spaces
        .filter(
          (row) =>
            row.kind !== "personal" || reachesPersonal(c.get("webScope")),
        )
        .map((row) => ({
          ...row,
          wrapped: enc(row.wrapped),
          signature: enc(row.signature),
        })),
    });
  });
  routes.get("/spaces/:id/chain", device, async (c) => {
    const chain = await keys.epochChain(
      c.get("user").id,
      c.req.param("id"),
      c.get("webScope"),
    );
    return c.json({
      chain: chain.map((row) => ({
        epoch: row.epoch,
        wrappedPrevious: enc(row.wrappedPrevious),
      })),
    });
  });
  routes.post("/spaces/:id/rotate", device, requirePersonal, async (c) => {
    const body = await parse(
      z.object({
        epoch: z.number().int().min(1),
        grants: z.array(grantSchema).min(1).max(1000),
        wrappedPrevious: b64,
      }),
      c.req.raw,
    );
    await keys.rotate(
      c.get("user").id,
      c.get("deviceId"),
      c.req.param("id"),
      body,
    );
    return c.json({ ok: true });
  });

  return routes;
}

/**
 * The account's key directory as clients read it (`GET /api/v1/keys`), bytes as base64url. The
 * task runner gets the same document with each job, to check who wrote what it opens.
 */
export function keyDirectoryJson(status: Awaited<ReturnType<Keys["status"]>>) {
  return {
    account: status.account
      ? {
          signPk: enc(status.account.signPk),
          encPk: enc(status.account.encPk),
          generation: status.account.generation,
          rotations: status.account.rotations.map((row) => ({
            statement: enc(row.statement),
            previous: enc(row.previous),
          })),
        }
      : null,
    hasRecovery: status.hasRecovery,
    recoveryVersion: status.recoveryVersion,
    passkeys: status.passkeys,
    passwordUnlock: status.passwordUnlock,
    rotationPending: status.rotationPending,
    startedOverAt: status.startedOverAt,
    devices: status.devices.map(deviceJson),
    removedDevices: status.removedDevices.map((row) => ({
      ...row,
      signPk: enc(row.signPk),
      encPk: enc(row.encPk),
      certificate: enc(row.certificate),
      removal: row.removal && {
        ...row.removal,
        signature: enc(row.removal.signature),
      },
    })),
  };
}

/** A device as JSON. */
function deviceJson(row: {
  id: string;
  name: string;
  platform: string;
  signPk: Uint8Array;
  encPk: Uint8Array;
  certificate: Uint8Array;
  certifiedAtMs: number;
  generation: number;
  createdAt: Date;
  lastSeenAt: Date;
}) {
  return {
    ...row,
    signPk: enc(row.signPk),
    encPk: enc(row.encPk),
    certificate: enc(row.certificate),
  };
}
