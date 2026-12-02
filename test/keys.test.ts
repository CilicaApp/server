import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { deviceRebindMessage } from "../src/crypto/signatures.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import {
  b64,
  certifiedDevice,
  grant,
  random,
  type SigningKey,
  signingKey,
} from "./support/client-keys.ts";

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
  const response = await request("/api/auth/sign-in/email", {
    method: "POST",
    json: { email, password: PASSWORD },
  });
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
      { email, name: "Keys", password: PASSWORD },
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
  test("an existing device approves a new one, which then collects its sealed keys", async () => {
    const tokenB = await signIn();
    const deviceB = await certifiedDevice(userId, accountKey, "Second Mac");
    const { id, signPk, encPk, name, platform } = deviceB.json;

    // The new device asks to join
    const asked = await body(
      await api("/devices/approvals", tokenB, {
        method: "POST",
        json: { id, name, platform, signPk, encPk },
      }),
    );
    expect(
      (await body(await api(`/devices/approvals/${asked.id}/result`, tokenB)))
        .status,
    ).toBe("pending");

    // A certificate signed by the wrong key is refused
    const stranger = await signingKey();
    const forged = await certifiedDevice(userId, stranger);
    const refused = await api(
      `/devices/approvals/${asked.id}/approve`,
      tokenA,
      {
        method: "POST",
        device: deviceA.json.id,
        json: {
          sealedAccountKeys: b64(random(96)),
          certificate: forged.json.certificate,
          certifiedAtMs: forged.json.certifiedAtMs,
        },
      },
    );
    expect(refused.status).toBe(400);

    // The existing device sees and approves it
    const pending = await body(
      await api("/devices/approvals", tokenA, { device: deviceA.json.id }),
    );
    expect(pending.approvals.map((row: { id: string }) => row.id)).toContain(
      asked.id,
    );
    const sealed = random(96);
    const approved = await api(
      `/devices/approvals/${asked.id}/approve`,
      tokenA,
      {
        method: "POST",
        device: deviceA.json.id,
        json: {
          sealedAccountKeys: b64(sealed),
          certificate: deviceB.json.certificate,
          certifiedAtMs: deviceB.json.certifiedAtMs,
        },
      },
    );
    expect(approved.status).toBe(200);

    // The new device collects the sealed keys once, and is now a device
    const result = await body(
      await api(`/devices/approvals/${asked.id}/result`, tokenB),
    );
    expect(result.status).toBe("approved");
    expect(result.sealedAccountKeys).toBe(b64(sealed));
    // A lost answer can be fetched again
    expect(
      (await body(await api(`/devices/approvals/${asked.id}/result`, tokenB)))
        .status,
    ).toBe("approved");
    expect((await api("/spaces", tokenB, { device: id })).status).toBe(200);

    // Removing it ends its session
    expect(
      (
        await api(`/devices/${id}`, tokenA, {
          method: "DELETE",
          device: deviceA.json.id,
        })
      ).status,
    ).toBe(200);
    expect((await api("/me", tokenB)).status).toBe(401);

    // It leaves the device list but stays in the directory, so its earlier writes still verify
    const after = await body(await api("/keys", tokenA));
    expect(after.devices.map((row: { id: string }) => row.id)).not.toContain(
      id,
    );
    expect(after.removedDevices.map((row: { id: string }) => row.id)).toContain(
      id,
    );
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

describe("approval requests", () => {
  test("the asking device can cancel, and registered devices can't ask again", async () => {
    const token = await signIn();
    const fresh = await certifiedDevice(userId, accountKey, "Spare");
    const { id, name, platform, signPk, encPk } = fresh.json;
    const asked = await body(
      await api("/devices/approvals", token, {
        method: "POST",
        json: { id, name, platform, signPk, encPk },
      }),
    );
    expect(
      (await api(`/devices/approvals/${asked.id}`, token, { method: "DELETE" }))
        .status,
    ).toBe(204);
    expect(
      (await api(`/devices/approvals/${asked.id}/result`, token)).status,
    ).toBe(404);

    const again = await api("/devices/approvals", token, {
      method: "POST",
      json: { id: deviceA.json.id, name, platform, signPk, encPk },
    });
    expect(again.status).toBe(409);
  });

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
