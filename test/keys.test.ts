import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { device } from "../src/db/schema/index.ts";
import { deviceRebindMessage } from "../src/crypto/signatures.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import {
  b64,
  certifiedDevice,
  grant,
  random,
  removalStatement,
  type SigningKey,
  signingKey,
} from "./support/client-keys.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";

const { services, request } = await createTestServer();
afterAll(() => services.close());

const PASSWORD = "correct horse battery";
let email: string;
let userId: string;
let accountKey: SigningKey;
let personalSpaceId: string;
let deviceA: Awaited<ReturnType<typeof certifiedDevice>>;
let tokenA: string;

/** Signs in and returns a fresh bearer token (a new session each time). */
async function signIn(): Promise<string> {
  const response = await signInWithPassword(request, email, PASSWORD);
  return response.headers.get("set-auth-token")!;
}

/** Calls the API as a session, optionally as a device. */
function api(
  path: string,
  token: string,
  init: RequestInit & { json?: unknown; device?: string } = {},
) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (init.device) headers.set("x-cilica-device", init.device);
  return request(`/api/v1${path}`, { ...init, headers });
}

beforeAll(async () => {
  email = uniqueEmail();
  userId = (
    await services.accounts.provision(
      {
        email,
        name: "Keys",
        password: (await registerPassword(request, PASSWORD)).value,
      },
      SYSTEM,
    )
  ).id;
  accountKey = await signingKey();
  deviceA = await certifiedDevice(userId, accountKey, "First Mac");
  personalSpaceId = Bun.randomUUIDv7();
  tokenA = await signIn();
});

describe("first device", () => {
  test("starts with no keys", async () => {
    const status = await body(await api("/keys", tokenA));
    expect(status.account).toBeNull();
  });

  test("refuses a certificate not signed by the account key", async () => {
    const stranger = await signingKey();
    const forged = await certifiedDevice(userId, stranger);
    const response = await api("/keys", tokenA, {
      method: "POST",
      json: {
        signPk: b64(accountKey.publicKey),
        encPk: b64(random(32)),
        recoveryWrap: b64(random(120)),
        device: forged.json,
        personalSpace: {
          id: personalSpaceId,
          grant: await grant(
            forged.key,
            forged.json.id,
            personalSpaceId,
            0,
            userId,
          ),
        },
      },
    });
    expect(response.status).toBe(400);
    expect((await body(response)).error.code).toBe("bad_certificate");
  });

  test("sets up encryption once", async () => {
    const setup = {
      signPk: b64(accountKey.publicKey),
      encPk: b64(random(32)),
      recoveryWrap: b64(random(120)),
      device: deviceA.json,
      personalSpace: {
        id: personalSpaceId,
        grant: await grant(
          deviceA.key,
          deviceA.json.id,
          personalSpaceId,
          0,
          userId,
        ),
      },
    };
    expect(
      (await api("/keys", tokenA, { method: "POST", json: setup })).status,
    ).toBe(201);
    expect(
      (await api("/keys", tokenA, { method: "POST", json: setup })).status,
    ).toBe(409);

    const status = await body(await api("/keys", tokenA));
    expect(status.account.signPk).toBe(b64(accountKey.publicKey));
    expect(status.devices).toHaveLength(1);
  });

  test("device-only endpoints need this device's own session", async () => {
    expect((await api("/spaces", tokenA)).status).toBe(403);
    expect(
      (await api("/spaces", tokenA, { device: deviceA.json.id })).status,
    ).toBe(200);
    const otherSession = await signIn();
    expect(
      (await api("/spaces", otherSession, { device: deviceA.json.id })).status,
    ).toBe(403);
  });
});

describe("adding a device", () => {
  test("a new device signs in, registers itself with keys it unlocked, and can be removed", async () => {
    const tokenB = await signIn();
    const deviceB = await certifiedDevice(userId, accountKey, "Second Mac");
    const { id } = deviceB.json;

    // Signed in but not yet a device
    expect((await api("/devices/current", tokenB, { device: id })).status).toBe(
      403,
    );

    // A certificate signed by the wrong key is refused
    const stranger = await signingKey();
    const forged = await certifiedDevice(userId, stranger);
    const refused = await api("/devices/recovered", tokenB, {
      method: "POST",
      json: forged.json,
    });
    expect(refused.status).toBe(400);

    // Holding the account key, it certifies itself and becomes a device on this session
    const registered = await api("/devices/recovered", tokenB, {
      method: "POST",
      json: deviceB.json,
    });
    expect(registered.status).toBe(201);
    expect(
      await body(await api("/devices/current", tokenB, { device: id })),
    ).toEqual({ id });
    expect((await api("/spaces", tokenB, { device: id })).status).toBe(200);

    // Device approval is gone
    expect((await api("/devices/approvals", tokenA)).status).toBe(404);

    // Removing it needs the removing device's signature over this very removal
    const remove = (json: unknown) =>
      api(`/devices/${id}`, tokenA, {
        method: "DELETE",
        device: deviceA.json.id,
        json,
      });
    expect((await remove(undefined)).status).toBe(400);
    const statement = await removalStatement(
      deviceA.key,
      deviceA.json.id,
      userId,
      id,
    );
    const refusals = [
      // Signed by another key, or for another device
      await removalStatement(stranger, deviceA.json.id, userId, id),
      await removalStatement(
        deviceA.key,
        deviceA.json.id,
        userId,
        deviceA.json.id,
      ),
      // Its time changed
      { ...statement, atMs: statement.atMs + 1 },
    ];
    for (const json of refusals) {
      const refused = await remove(json);
      expect(refused.status).toBe(400);
      expect((await body(refused)).error.code).toBe("removal_signature");
    }
    expect((await api("/me", tokenB)).status).toBe(200);

    // Removing it ends its session
    expect((await remove(statement)).status).toBe(200);
    expect((await api("/me", tokenB)).status).toBe(401);

    // It leaves the device list but stays in the directory, with the statement, so clients can
    // check who removed it and its earlier writes still verify
    const after = await body(await api("/keys", tokenA));
    expect(after.devices.map((row: { id: string }) => row.id)).not.toContain(
      id,
    );
    const removed = after.removedDevices.find(
      (row: { id: string }) => row.id === id,
    );
    expect(removed.removal).toEqual({
      deviceId: deviceA.json.id,
      atMs: statement.atMs,
      signature: statement.signature,
    });

    // A device that isn't on the account can't be removed
    expect(
      (
        await api(`/devices/not-a-device`, tokenA, {
          method: "DELETE",
          device: deviceA.json.id,
          json: statement,
        })
      ).status,
    ).toBe(404);

    // Removed before statements existed: a current device signs one later, kept the same way
    await services.db.primary
      .update(device)
      .set({ removedBy: null, removedAtMs: null, removalSignature: null })
      .where(eq(device.id, id));
    const later = await removalStatement(
      deviceA.key,
      deviceA.json.id,
      userId,
      id,
      statement.atMs + 1000,
    );
    expect((await remove(later)).status).toBe(200);
    const signed = (await body(await api("/keys", tokenA))).removedDevices.find(
      (row: { id: string }) => row.id === id,
    );
    expect(signed.removal.atMs).toBe(later.atMs);

    // Never twice, and never with a forged one
    expect((await remove(statement)).status).toBe(404);
    expect((await remove({ ...later, atMs: later.atMs + 1 })).status).toBe(400);
  });
});

describe("recovery", () => {
  test("a device with the recovery key gets the wrap and registers itself", async () => {
    const tokenC = await signIn();
    const wrap = await body(await api("/keys/recovery", tokenC));
    expect(wrap.wrapped).toBeString();

    const deviceC = await certifiedDevice(userId, accountKey, "New laptop");
    expect(
      (
        await api("/devices/recovered", tokenC, {
          method: "POST",
          json: deviceC.json,
        })
      ).status,
    ).toBe(201);
    expect(
      (await api("/spaces", tokenC, { device: deviceC.json.id })).status,
    ).toBe(200);

    // Registering the same device id again is a clear conflict
    const again = await api("/devices/recovered", tokenC, {
      method: "POST",
      json: deviceC.json,
    });
    expect(again.status).toBe(409);
    expect((await body(again)).error.code).toBe("device_exists");
  });
});

describe("space keys", () => {
  test("rotation moves one epoch at a time and chains the old key", async () => {
    const rotate = async (epoch: number) =>
      api(`/spaces/${personalSpaceId}/rotate`, tokenA, {
        method: "POST",
        device: deviceA.json.id,
        json: {
          epoch,
          grants: [
            await grant(
              deviceA.key,
              deviceA.json.id,
              personalSpaceId,
              epoch,
              userId,
            ),
          ],
          wrappedPrevious: b64(random(72)),
        },
      });
    expect((await rotate(1)).status).toBe(200);
    expect((await rotate(1)).status).toBe(409);

    const spaces = await body(
      await api("/spaces", tokenA, { device: deviceA.json.id }),
    );
    expect(spaces.spaces[0].epoch).toBe(1);
    const chain = await body(
      await api(`/spaces/${personalSpaceId}/chain`, tokenA, {
        device: deviceA.json.id,
      }),
    );
    expect(chain.chain).toHaveLength(1);
  });

  test("grants must be signed by the acting device", async () => {
    const stranger = await signingKey();
    const response = await api(`/spaces/${personalSpaceId}/rotate`, tokenA, {
      method: "POST",
      device: deviceA.json.id,
      json: {
        epoch: 3,
        grants: [
          await grant(stranger, deviceA.json.id, personalSpaceId, 2, userId),
        ],
        wrappedPrevious: b64(random(72)),
      },
    });
    expect(response.status).toBe(400);
  });
});

describe("signing in again on a device", () => {
  test("the device re-attaches by signing a challenge with its key", async () => {
    const tokenD = await signIn();
    const { challenge } = await body(
      await api(`/devices/${deviceA.json.id}/challenge`, tokenD, {
        method: "POST",
      }),
    );
    const raw = new Uint8Array(Buffer.from(challenge, "base64url"));

    // A signature from another key is refused
    const stranger = await signingKey();
    const bad = await api(`/devices/${deviceA.json.id}/rebind`, tokenD, {
      method: "POST",
      json: {
        challenge,
        signature: b64(
          await stranger.sign(deviceRebindMessage(deviceA.json.id, raw)),
        ),
      },
    });
    expect(bad.status).toBe(403);

    const good = await api(`/devices/${deviceA.json.id}/rebind`, tokenD, {
      method: "POST",
      json: {
        challenge,
        signature: b64(
          await deviceA.key.sign(deviceRebindMessage(deviceA.json.id, raw)),
        ),
      },
    });
    expect(good.status).toBe(200);
    expect(
      (await api("/spaces", tokenD, { device: deviceA.json.id })).status,
    ).toBe(200);
    expect(
      (await api("/spaces", tokenA, { device: deviceA.json.id })).status,
    ).toBe(403);
    tokenA = tokenD;
  });
});

describe("recovery keys", () => {
  test("a new recovery key is stored even when none existed", async () => {
    await services.db.primary.execute(
      `DELETE FROM recovery_wrap WHERE user_id = '${userId}'`,
    );
    expect(
      (
        await api("/keys/recovery", tokenA, {
          method: "PUT",
          device: deviceA.json.id,
          json: { wrapped: b64(random(120)) },
        })
      ).status,
    ).toBe(200);
    expect((await api("/keys/recovery", tokenA)).status).toBe(200);
  });
});
