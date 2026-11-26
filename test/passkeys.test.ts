import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { deviceCertificateMessage } from "../src/crypto/signatures.ts";
import { auditEvent, keyRelay, passkey } from "../src/db/schema/index.ts";
import { body, createTestServer } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import {
  b64,
  grant,
  passkeyCertificate,
  random,
  rotationStatement,
  type SigningKey,
  signingKey,
} from "./support/client-keys.ts";

const server = await createTestServer();
const { services } = server;
afterAll(async () => {
  server.app.pages.stop();
  await services.close();
});

/** A passkey of the account, as Better Auth stores one after registering it. */
async function addPasskey(userId: string, name = "iCloud Keychain") {
  const id = Bun.randomUUIDv7();
  const credentialId = b64(random(20));
  await services.db.primary.insert(passkey).values({
    id,
    name,
    userId,
    publicKey: b64(random(77)),
    credentialID: credentialId,
    counter: 0,
    deviceType: "multiDevice",
    backedUp: true,
    createdAt: new Date(),
  });
  return { id, credentialId };
}

/** Lets a passkey unlock the account, with a certificate from `signer` (the account key by default). */
async function allow(
  me: ReadyAccount,
  key: { id: string; credentialId: string },
  options: {
    signer?: SigningKey;
    accountId?: string;
    credentialId?: string;
    publicKey?: Uint8Array;
  } = {},
) {
  const certificate = await passkeyCertificate(
    options.signer ?? me.accountKey,
    options.accountId ?? me.userId,
    options.credentialId ?? key.credentialId,
    options.publicKey ?? random(32),
  );
  return me.api(`/keys/passkeys/${key.id}`, {
    method: "PUT",
    json: { certificate: b64(certificate), wrap: b64(random(180)) },
  });
}

/** A full rotation body for an account with one device, keeping `passkeys`. */
async function rotation(
  me: ReadyAccount,
  next: SigningKey,
  generation: number,
  passkeys: Array<{ id: string; certificate: string; wrap: string }>,
) {
  const directory = await body(await me.api("/keys"));
  const mine = directory.devices[0];
  const certifiedAtMs = Date.now();
  const certificate = await next.sign(
    deviceCertificateMessage({
      accountId: me.userId,
      deviceId: me.deviceId,
      signPk: Buffer.from(mine.signPk, "base64url"),
      encPk: Buffer.from(mine.encPk, "base64url"),
      certifiedAtMs,
    }),
  );
  const { wrapped, signature } = await grant(
    me.deviceKey,
    me.deviceId,
    me.spaceId,
    generation,
    me.userId,
  );
  return {
    statement: b64(
      await rotationStatement(
        me.userId,
        generation,
        me.accountKey,
        next,
        random(32),
      ),
    ),
    devices: [
      { id: me.deviceId, certificate: b64(certificate), certifiedAtMs },
    ],
    handoffs: [],
    recoveryWrap: b64(random(180)),
    passkeys,
    personalSpace: {
      epoch: generation,
      grant: { wrapped, signature },
      wrappedPrevious: b64(random(72)),
    },
  };
}

// ---------- Certificates ---------- //

describe("letting a passkey unlock the account", () => {
  test("takes a certificate from the account key for this passkey", async () => {
    const me = await readyAccount(server);
    const key = await addPasskey(me.userId);
    const publicKey = random(32);
    const certificate = await passkeyCertificate(
      me.accountKey,
      me.userId,
      key.credentialId,
      publicKey,
    );
    const response = await me.api(`/keys/passkeys/${key.id}`, {
      method: "PUT",
      json: { certificate: b64(certificate), wrap: b64(random(180)) },
    });
    expect(response.status).toBe(200);

    // Listed with its certificate, counted in the key directory, and audited
    const listed = (await body(await me.api("/keys/passkeys"))).passkeys;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: key.id,
      name: "iCloud Keychain",
      credentialId: key.credentialId,
      backedUp: true,
      unlock: {
        publicKey: b64(publicKey),
        certificate: b64(certificate),
        generation: 0,
        lastUsedAt: null,
      },
    });
    const directory = await body(await me.api("/keys"));
    expect(directory.passkeys).toBe(1);
    expect(directory.rotationPending).toBe(false);
    const audit = await services.db.primary
      .select()
      .from(auditEvent)
      .where(eq(auditEvent.targetId, key.id));
    expect(audit.map((row) => row.action)).toContain("passkey.unlock_add");
  });

  test("lists passkeys that only sign in", async () => {
    const me = await readyAccount(server);
    const key = await addPasskey(me.userId, "YubiKey");
    const listed = (await body(await me.api("/keys/passkeys"))).passkeys;
    expect(listed).toEqual([
      expect.objectContaining({ id: key.id, name: "YubiKey", unlock: null }),
    ]);
  });

  test("refuses certificates for another account, another passkey or under another key", async () => {
    const me = await readyAccount(server);
    const key = await addPasskey(me.userId);
    const other = await addPasskey(me.userId);
    const refusals = [
      await allow(me, key, { accountId: Bun.randomUUIDv7() }),
      await allow(me, key, { credentialId: other.credentialId }),
      await allow(me, key, { signer: await signingKey() }),
      await allow(me, key, { publicKey: new Uint8Array(32) }),
    ];
    for (const response of refusals) {
      expect(response.status).toBe(400);
      expect((await body(response)).error.code).toBe("bad_certificate");
    }
    expect((await body(await me.api("/keys"))).passkeys).toBe(0);
  });

  test("refuses someone else's passkey, and accounts without keys", async () => {
    const me = await readyAccount(server);
    const stranger = await readyAccount(server);
    const theirs = await addPasskey(stranger.userId);
    expect((await allow(me, theirs)).status).toBe(404);

    // An account that never set up encryption
    const fresh = await readyAccount(server);
    await services.db
      .sql`DELETE FROM account_key WHERE user_id = ${fresh.userId}`;
    const key = await addPasskey(fresh.userId);
    const response = await allow(fresh, key);
    expect(response.status).toBe(409);
    expect((await body(response)).error.code).toBe("keys_missing");
  });

  test("refuses a wrap of the wrong size", async () => {
    const me = await readyAccount(server);
    const key = await addPasskey(me.userId);
    const certificate = await passkeyCertificate(
      me.accountKey,
      me.userId,
      key.credentialId,
      random(32),
    );
    const response = await me.api(`/keys/passkeys/${key.id}`, {
      method: "PUT",
      json: { certificate: b64(certificate), wrap: b64(random(4000)) },
    });
    expect(response.status).toBe(400);
  });
});

// ---------- Wraps ---------- //

describe("unlocking with a passkey", () => {
  test("hands back the wrap for its credential and notes it as used", async () => {
    const me = await readyAccount(server);
    const key = await addPasskey(me.userId);
    const wrap = random(180);
    const certificate = await passkeyCertificate(
      me.accountKey,
      me.userId,
      key.credentialId,
      random(32),
    );
    await me.api(`/keys/passkeys/${key.id}`, {
      method: "PUT",
      json: { certificate: b64(certificate), wrap: b64(wrap) },
    });

    const query = new URLSearchParams({ credentialId: key.credentialId });
    const response = await me.api(`/keys/passkeys/wrap?${query}`);
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({
      passkeyId: key.id,
      wrap: b64(wrap),
      generation: 0,
    });
    const listed = (await body(await me.api("/keys/passkeys"))).passkeys;
    expect(listed[0].unlock.lastUsedAt).not.toBeNull();
  });

  test("says when a passkey doesn't unlock, including someone else's", async () => {
    const me = await readyAccount(server);
    const stranger = await readyAccount(server);
    const signsInOnly = await addPasskey(me.userId);
    const theirs = await addPasskey(stranger.userId);
    expect((await allow(stranger, theirs)).status).toBe(200);
    for (const credentialId of [
      signsInOnly.credentialId,
      theirs.credentialId,
    ]) {
      const query = new URLSearchParams({ credentialId });
      const response = await me.api(`/keys/passkeys/wrap?${query}`);
      expect(response.status).toBe(404);
      expect((await body(response)).error.code).toBe("no_passkey_wrap");
    }
  });
});

// ---------- Removing ---------- //

describe("removing a passkey", () => {
  test("one that unlocked marks the account for a rotation", async () => {
    const me = await readyAccount(server);
    const unlocks = await addPasskey(me.userId);
    const signsIn = await addPasskey(me.userId);
    expect((await allow(me, unlocks)).status).toBe(200);

    // A passkey that only signs in owes nothing
    expect(
      (await me.api(`/keys/passkeys/${signsIn.id}`, { method: "DELETE" }))
        .status,
    ).toBe(204);
    expect((await body(await me.api("/keys"))).rotationPending).toBe(false);

    // One that unlocked goes with its wrap, and the keys must move on
    expect(
      (await me.api(`/keys/passkeys/${unlocks.id}`, { method: "DELETE" }))
        .status,
    ).toBe(204);
    const directory = await body(await me.api("/keys"));
    expect(directory.rotationPending).toBe(true);
    expect(directory.passkeys).toBe(0);
    expect((await body(await me.api("/keys/passkeys"))).passkeys).toEqual([]);
    const audit = await services.db.primary
      .select()
      .from(auditEvent)
      .where(eq(auditEvent.targetId, unlocks.id));
    expect(audit.map((row) => row.action)).toContain("passkey.remove");
  });

  test("through Better Auth's own endpoint, one that unlocked still marks the account", async () => {
    const me = await readyAccount(server);
    const unlocks = await addPasskey(me.userId);
    const signsIn = await addPasskey(me.userId);
    expect((await allow(me, unlocks)).status).toBe(200);

    /** Deletes a passkey the way Better Auth's client does. */
    const removeThroughAuth = (id: string) =>
      server.request("/api/auth/passkey/delete-passkey", {
        method: "POST",
        headers: { authorization: `Bearer ${me.token}` },
        json: { id },
      });

    // A sign-in-only passkey owes nothing
    expect((await removeThroughAuth(signsIn.id)).status).toBe(200);
    expect((await body(await me.api("/keys"))).rotationPending).toBe(false);

    // One that unlocked goes, and the keys must move on
    expect((await removeThroughAuth(unlocks.id)).status).toBe(200);
    const directory = await body(await me.api("/keys"));
    expect(directory.rotationPending).toBe(true);
    expect(directory.passkeys).toBe(0);
    expect((await body(await me.api("/keys/passkeys"))).passkeys).toEqual([]);
    const audit = await services.db.primary
      .select()
      .from(auditEvent)
      .where(eq(auditEvent.targetId, unlocks.id));
    expect(audit.map((row) => row.action)).toContain("passkey.remove");
  });

  test("someone else's isn't found", async () => {
    const me = await readyAccount(server);
    const stranger = await readyAccount(server);
    const theirs = await addPasskey(stranger.userId);
    expect(
      (await me.api(`/keys/passkeys/${theirs.id}`, { method: "DELETE" }))
        .status,
    ).toBe(404);
    expect(
      (await body(await stranger.api("/keys/passkeys"))).passkeys,
    ).toHaveLength(1);
  });
});

// ---------- Rotation ---------- //

describe("rotating with passkeys", () => {
  test("keeps the passkeys it re-certifies, drops the rest and clears the pending rotation", async () => {
    const me = await readyAccount(server);
    const kept = await addPasskey(me.userId, "Kept");
    const dropped = await addPasskey(me.userId, "Dropped");
    const removed = await addPasskey(me.userId, "Removed");
    for (const key of [kept, dropped, removed])
      expect((await allow(me, key)).status).toBe(200);
    await me.api(`/keys/passkeys/${removed.id}`, { method: "DELETE" });
    expect((await body(await me.api("/keys"))).rotationPending).toBe(true);

    // A certificate under the old key, or for a passkey that doesn't unlock, is refused
    const next = await signingKey();
    const nextKey = random(32);
    const recertified = {
      id: kept.id,
      certificate: b64(
        await passkeyCertificate(next, me.userId, kept.credentialId, nextKey),
      ),
      wrap: b64(random(180)),
    };
    const oldKey = await me.api("/keys/rotate", {
      method: "POST",
      json: await rotation(me, next, 1, [
        {
          ...recertified,
          certificate: b64(
            await passkeyCertificate(
              me.accountKey,
              me.userId,
              kept.credentialId,
              nextKey,
            ),
          ),
        },
      ]),
    });
    expect(oldKey.status).toBe(400);
    expect((await body(oldKey)).error.code).toBe("bad_certificate");
    const signsInOnly = await addPasskey(me.userId);
    const unknown = await me.api("/keys/rotate", {
      method: "POST",
      json: await rotation(me, next, 1, [
        {
          id: signsInOnly.id,
          certificate: b64(
            await passkeyCertificate(
              next,
              me.userId,
              signsInOnly.credentialId,
              nextKey,
            ),
          ),
          wrap: b64(random(180)),
        },
      ]),
    });
    expect((await body(unknown)).error.code).toBe("bad_rotation");

    // The rotation keeps one passkey and drops the other
    const ok = await me.api("/keys/rotate", {
      method: "POST",
      json: await rotation(me, next, 1, [recertified]),
    });
    expect(ok.status).toBe(200);
    const directory = await body(await me.api("/keys"));
    expect(directory.rotationPending).toBe(false);
    expect(directory.passkeys).toBe(1);
    const listed = (await body(await me.api("/keys/passkeys"))).passkeys;
    const byId = new Map(
      listed.map((row: { id: string }) => [row.id, row] as const),
    );
    expect(byId.get(kept.id)).toMatchObject({
      unlock: {
        publicKey: b64(nextKey),
        certificate: recertified.certificate,
        generation: 1,
      },
    });
    // The dropped one still signs in, but no longer unlocks
    expect(byId.get(dropped.id)).toMatchObject({ unlock: null });
  });

  test("older clients that send no passkeys drop every one", async () => {
    const me = await readyAccount(server);
    const key = await addPasskey(me.userId);
    expect((await allow(me, key)).status).toBe(200);
    const { passkeys: _, ...older } = await rotation(
      me,
      await signingKey(),
      1,
      [],
    );
    expect(
      (await me.api("/keys/rotate", { method: "POST", json: older })).status,
    ).toBe(200);
    expect((await body(await me.api("/keys"))).passkeys).toBe(0);
  });
});

// ---------- Relays ---------- //

describe("key relays", () => {
  test("start empty, fill once, and end", async () => {
    const me = await readyAccount(server);
    const started = await me.api("/keys/relays", { method: "POST", json: {} });
    expect(started.status).toBe(201);
    const { id, expiresAt } = await body(started);
    expect(new Date(expiresAt).getTime() - Date.now()).toBeGreaterThan(
      9 * 60 * 1000,
    );
    expect(await body(await me.api(`/keys/relays/${id}`))).toEqual({
      sealed: null,
      expiresAt,
    });

    // The other side fills it, once
    const sealed = random(172);
    expect(
      (
        await me.api(`/keys/relays/${id}`, {
          method: "PUT",
          json: { sealed: b64(sealed) },
        })
      ).status,
    ).toBe(200);
    const again = await me.api(`/keys/relays/${id}`, {
      method: "PUT",
      json: { sealed: b64(random(172)) },
    });
    expect(again.status).toBe(409);
    expect((await body(again)).error.code).toBe("relay_filled");
    expect((await body(await me.api(`/keys/relays/${id}`))).sealed).toBe(
      b64(sealed),
    );

    // Ending it removes it
    expect(
      (await me.api(`/keys/relays/${id}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect((await me.api(`/keys/relays/${id}`)).status).toBe(404);
    expect(
      (await me.api(`/keys/relays/${id}`, { method: "DELETE" })).status,
    ).toBe(204);
  });

  test("can start filled, and refuse oversized bundles", async () => {
    const me = await readyAccount(server);
    const sealed = random(172);
    const { id } = await body(
      await me.api("/keys/relays", {
        method: "POST",
        json: { sealed: b64(sealed) },
      }),
    );
    expect((await body(await me.api(`/keys/relays/${id}`))).sealed).toBe(
      b64(sealed),
    );
    expect(
      (
        await me.api("/keys/relays", {
          method: "POST",
          json: { sealed: b64(random(2000)) },
        })
      ).status,
    ).toBe(400);
  });

  test("only answer the account that started them", async () => {
    const me = await readyAccount(server);
    const stranger = await readyAccount(server);
    const { id } = await body(
      await me.api("/keys/relays", { method: "POST", json: {} }),
    );
    expect((await stranger.api(`/keys/relays/${id}`)).status).toBe(404);
    expect(
      (
        await stranger.api(`/keys/relays/${id}`, {
          method: "PUT",
          json: { sealed: b64(random(172)) },
        })
      ).status,
    ).toBe(404);
    await stranger.api(`/keys/relays/${id}`, { method: "DELETE" });
    expect((await me.api(`/keys/relays/${id}`)).status).toBe(200);
    expect((await me.api("/keys/relays/not-a-relay")).status).toBe(404);
  });

  test("expire after ten minutes and are swept", async () => {
    const me = await readyAccount(server);
    const { id } = await body(
      await me.api("/keys/relays", { method: "POST", json: {} }),
    );
    await services.db.primary
      .update(keyRelay)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(keyRelay.id, id));
    expect((await me.api(`/keys/relays/${id}`)).status).toBe(404);
    expect(
      (
        await me.api(`/keys/relays/${id}`, {
          method: "PUT",
          json: { sealed: b64(random(172)) },
        })
      ).status,
    ).toBe(404);
    expect(await services.relays.sweep()).toBeGreaterThanOrEqual(1);
    expect(
      await services.db.primary
        .select()
        .from(keyRelay)
        .where(eq(keyRelay.id, id)),
    ).toEqual([]);
  });

  test("are limited per account, with a message that says what to do", async () => {
    const me = await readyAccount(server);
    for (let i = 0; i < 20; i++)
      expect(
        (await me.api("/keys/relays", { method: "POST", json: {} })).status,
      ).toBe(201);
    const refused = await me.api("/keys/relays", { method: "POST", json: {} });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).not.toBeNull();
    expect((await body(refused)).error.message).toContain("Wait 10 minutes");
  });
});
