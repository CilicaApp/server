import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, like } from "drizzle-orm";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { deviceCertificateMessage } from "../src/crypto/signatures.ts";
import {
  accountKey,
  auditEvent,
  session,
  user,
  verification,
} from "../src/db/schema/index.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import {
  b64,
  grant,
  passwordCertificate,
  random,
  rotationStatement,
  type SigningKey,
  signingKey,
} from "./support/client-keys.ts";
import {
  passwordProof,
  registerPassword,
  signInWithPassword,
  TEST_PASSWORD,
} from "./support/passwords.ts";

// Capture everything the server writes, at the most verbose level
const lines: string[] = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  lines.push(
    typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
  );
  return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

const server = await createTestServer({ CILICA_LOG_LEVEL: "debug" });
const { services, request } = server;
afterAll(async () => {
  process.stdout.write = write;
  server.app.pages.stop();
  await services.close();
});

/** Everything secret the tests send or receive, to look for in logs afterwards. */
const secrets: string[] = [];

/** Provisions an account with a password and returns its id, email and export key. */
async function accountWithPassword(password = TEST_PASSWORD) {
  const email = uniqueEmail();
  const registered = await registerPassword(request, password);
  secrets.push(registered.value.split("$").at(-1)!, registered.exportKey);
  const { id } = await services.accounts.provision(
    { email, name: "Password person", password: registered.value },
    SYSTEM,
  );
  return { id, email, exportKey: registered.exportKey };
}

/**
 * Puts a password unlock on the account, signed by `signer`, sealed to `publicKey`, with the
 * password's `endorsement` when given.
 */
async function putPasswordUnlock(
  me: ReadyAccount,
  publicKey: Uint8Array = random(32),
  signer: SigningKey = me.accountKey,
  endorsement?: { generation: number; signature: string },
) {
  const certificate = await passwordCertificate(signer, me.userId, publicKey);
  return me.api("/keys/password", {
    method: "PUT",
    json: {
      certificate: b64(certificate),
      wrap: b64(random(180)),
      endorsement,
    },
  });
}

/** A full rotation body for an account with one device, carrying `password` when given. */
async function rotation(
  me: ReadyAccount,
  next: SigningKey,
  password?: { certificate: string; wrap: string },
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
    1,
    me.userId,
  );
  return {
    statement: b64(
      await rotationStatement(me.userId, 1, me.accountKey, next, random(32)),
    ),
    devices: [
      { id: me.deviceId, certificate: b64(certificate), certifiedAtMs },
    ],
    handoffs: [],
    recoveryWrap: b64(random(180)),
    passkeys: [],
    password,
    personalSpace: {
      epoch: 1,
      grant: { wrapped, signature },
      wrappedPrevious: b64(random(72)),
    },
  };
}

// ---------- Signing in ---------- //

describe("signing in with an OPAQUE password", () => {
  test("the right password signs in, and gives the same export key it was registered with", async () => {
    const me = await accountWithPassword();
    const login = await passwordProof(request, me.email);
    expect(login.status).toBe(200);
    expect(login.exportKey).toBe(me.exportKey);
    secrets.push(login.proof!);

    const signIn = await request("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: me.email, password: login.proof },
    });
    expect(signIn.status).toBe(200);
    expect(signIn.headers.get("set-auth-token")).toBeString();
  });

  test("a wrong password and an unknown email fail the same way", async () => {
    const me = await accountWithPassword();
    expect(
      (await passwordProof(request, me.email, "not it at all")).status,
    ).toBe(401);

    // An unknown email gets an answer of the same shape, and then fails
    const unknown = await request("/api/auth/opaque/login", {
      method: "POST",
      json: {
        email: uniqueEmail("nobody"),
        startLoginRequest: (
          await import("@serenity-kit/opaque")
        ).client.startLogin({ password: TEST_PASSWORD }).startLoginRequest,
      },
    });
    expect(unknown.status).toBe(200);
    expect(Object.keys(await body(unknown)).sort()).toEqual([
      "loginId",
      "loginResponse",
    ]);
    expect((await passwordProof(request, uniqueEmail("nobody"))).status).toBe(
      401,
    );
  });

  test("a proof works once, and only for the account it was made for", async () => {
    const a = await accountWithPassword();
    const b = await accountWithPassword();
    const { proof } = await passwordProof(request, a.email);
    secrets.push(proof!);

    // Not for someone else
    const wrong = await request("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: b.email, password: proof },
    });
    expect(wrong.status).toBe(401);

    // Not twice, even for its own account (the wrong attempt above used it up)
    const again = await request("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: a.email, password: proof },
    });
    expect(again.status).toBe(401);
  });

  test("two-factor still comes after the password", async () => {
    const me = await accountWithPassword();
    await services.db.primary
      .update(user)
      .set({ twoFactorEnabled: true })
      .where(eq(user.id, me.id));
    const signIn = await signInWithPassword(request, me.email);
    expect(signIn.status).toBe(200);
    expect((await body(signIn)).twoFactorRedirect).toBe(true);
    // Better Auth still names the session it made and deleted; it doesn't sign anyone in
    const token = signIn.headers.get("set-auth-token");
    if (token)
      expect(
        (
          await request("/api/v1/me", {
            headers: { authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(401);
  });

  test("too many attempts for one account pause it, known or not", async () => {
    await services.settings.set("auth.passwordAttempts", 3, SYSTEM);
    try {
      const me = await accountWithPassword();
      for (let i = 0; i < 3; i++)
        expect(
          (await passwordProof(request, me.email, "guess guess guess")).status,
        ).toBe(401);
      const paused = await passwordProof(request, me.email);
      expect(paused.status).toBe(429);

      // An email without an account is counted the same way
      const nobody = uniqueEmail("nobody");
      for (let i = 0; i < 3; i++) await passwordProof(request, nobody);
      expect((await passwordProof(request, nobody)).status).toBe(429);
    } finally {
      await services.settings.set("auth.passwordAttempts", 10, SYSTEM);
    }
  });

  test("turning password sign-in off refuses it", async () => {
    const me = await accountWithPassword();
    await services.settings.set("auth.password", false, SYSTEM);
    try {
      expect((await passwordProof(request, me.email)).status).toBe(403);
    } finally {
      await services.settings.set("auth.password", true, SYSTEM);
    }
  });
});

// ---------- Storing a password ---------- //

describe("storing a password", () => {
  test("a password sent in the clear, or a registration id this server didn't issue, is refused", async () => {
    await services.settings.set("signup.policy", "open", SYSTEM);
    try {
      const plain = await request("/api/auth/sign-up/email", {
        method: "POST",
        json: { email: uniqueEmail(), name: "Plain", password: TEST_PASSWORD },
      });
      expect(plain.status).toBe(400);
      expect((await body(plain)).code).toBe("PASSWORD_NOT_PROTECTED");

      const { value } = await registerPassword(request);
      const [, , registrationId, record] = value.split("$");
      const [identifier, issuedAt] = registrationId!.split(".");
      const forged = `opaque$v1$${identifier}.${issuedAt}.${b64(random(32))}$${record}`;
      const refused = await request("/api/auth/sign-up/email", {
        method: "POST",
        json: { email: uniqueEmail(), name: "Forged", password: forged },
      });
      expect(refused.status).toBe(400);
    } finally {
      await services.settings.set("signup.policy", "invite", SYSTEM);
    }
  });

  test("signing up stores the record, and the email must be confirmed before signing in", async () => {
    await services.settings.set("signup.policy", "open", SYSTEM);
    try {
      const email = uniqueEmail();
      const signedUp = await request("/api/auth/sign-up/email", {
        method: "POST",
        json: {
          email,
          name: "New",
          password: (await registerPassword(request)).value,
        },
      });
      expect(signedUp.status).toBe(200);
      expect((await signInWithPassword(request, email)).status).toBe(403);
    } finally {
      await services.settings.set("signup.policy", "invite", SYSTEM);
    }
  });

  test("someone an admin adds gets a week-long link to choose a password", async () => {
    const email = uniqueEmail();
    const { id } = await services.accounts.provision(
      { email, name: "Added" },
      SYSTEM,
    );
    const [link] = await services.db.primary
      .select()
      .from(verification)
      .where(
        and(
          eq(verification.value, id),
          like(verification.identifier, "reset-password:%"),
        ),
      );
    expect(link).toBeDefined();
    expect(link!.expiresAt.getTime() - Date.now()).toBeGreaterThan(
      6 * 24 * 60 * 60 * 1000,
    );

    // Choosing the password confirms the email, so they can sign in straight away
    const token = link!.identifier.slice("reset-password:".length);
    const chosen = await request("/api/auth/reset-password", {
      method: "POST",
      json: { token, newPassword: (await registerPassword(request)).value },
    });
    expect(chosen.status).toBe(200);
    expect((await signInWithPassword(request, email)).status).toBe(200);
  });
});

// ---------- Password unlock ---------- //

describe("the password unlocking the account", () => {
  test("takes a certificate from the account key, and hands the wrap back", async () => {
    const me = await readyAccount(server);
    expect((await me.api("/keys/password")).status).toBe(404);
    expect((await body(await me.api("/keys"))).passwordUnlock).toBe(false);

    // Signed by another key, or naming an empty key: refused
    expect(
      (await putPasswordUnlock(me, random(32), await signingKey())).status,
    ).toBe(400);
    expect((await putPasswordUnlock(me, new Uint8Array(32))).status).toBe(400);

    // Signed by the account key: stored
    const publicKey = random(32);
    expect((await putPasswordUnlock(me, publicKey)).status).toBe(204);
    expect((await body(await me.api("/keys"))).passwordUnlock).toBe(true);
    const stored = await body(await me.api("/keys/password"));
    expect(stored.publicKey).toBe(b64(publicKey));
    expect(stored.generation).toBe(0);
    secrets.push(stored.wrap);
  });

  test("keeps the password's endorsement of the current keys, as it came", async () => {
    const me = await readyAccount(server);
    const publicKey = random(32);

    // Of another generation, or not a signature: refused
    const later = { generation: 1, signature: b64(random(64)) };
    const refused = await putPasswordUnlock(
      me,
      publicKey,
      me.accountKey,
      later,
    );
    expect(refused.status).toBe(400);
    expect((await body(refused)).error.code).toBe("bad_endorsement");
    const short = { generation: 0, signature: b64(random(32)) };
    expect(
      (await putPasswordUnlock(me, publicKey, me.accountKey, short)).status,
    ).toBe(400);

    // Of the current keys: handed back with the wrap
    const endorsement = { generation: 0, signature: b64(random(64)) };
    expect(
      (await putPasswordUnlock(me, publicKey, me.accountKey, endorsement))
        .status,
    ).toBe(204);
    expect((await body(await me.api("/keys/password"))).endorsement).toEqual(
      endorsement,
    );

    // Set again without one, as clients from before endorsements do: dropped
    expect((await putPasswordUnlock(me, publicKey)).status).toBe(204);
    expect((await body(await me.api("/keys/password"))).endorsement).toBeNull();
  });

  test("a rotation must carry it, for the same key", async () => {
    const me = await readyAccount(server);
    const publicKey = random(32);
    const endorsement = { generation: 0, signature: b64(random(64)) };
    await putPasswordUnlock(me, publicKey, me.accountKey, endorsement);
    const next = await signingKey();

    // Left out: refused
    const without = await me.api("/keys/rotate", {
      method: "POST",
      json: await rotation(me, next),
    });
    expect(without.status).toBe(400);

    // A different key: refused
    const other = await me.api("/keys/rotate", {
      method: "POST",
      json: await rotation(me, next, {
        certificate: b64(
          await passwordCertificate(next, me.userId, random(32)),
        ),
        wrap: b64(random(180)),
      }),
    });
    expect(other.status).toBe(400);

    // The same key, certified by the new account key: carried over
    const wrap = b64(random(180));
    const ok = await me.api("/keys/rotate", {
      method: "POST",
      json: await rotation(me, next, {
        certificate: b64(await passwordCertificate(next, me.userId, publicKey)),
        wrap,
      }),
    });
    expect(ok.status).toBe(200);
    const stored = await body(await me.api("/keys/password"));
    expect(stored).toMatchObject({ wrap, generation: 1 });

    // The endorsement stays: only the password can make a new one
    expect(stored.endorsement).toEqual(endorsement);
  });

  test("resetting the password removes it, ends sessions and moves the keys on", async () => {
    const me = await readyAccount(server);
    await putPasswordUnlock(me);

    // A reset link, as the forgot-password page asks for
    const asked = await request("/api/auth/request-password-reset", {
      method: "POST",
      json: { email: me.email, redirectTo: "/reset-password" },
    });
    expect(asked.status).toBe(200);
    const [link] = await services.db.primary
      .select()
      .from(verification)
      .where(
        and(
          eq(verification.value, me.userId),
          like(verification.identifier, "reset-password:%"),
        ),
      );
    const token = link!.identifier.slice("reset-password:".length);
    const reset = await request("/api/auth/reset-password", {
      method: "POST",
      json: {
        token,
        newPassword: (await registerPassword(request, "a brand new one")).value,
      },
    });
    expect(reset.status).toBe(200);

    // The old password no longer works, the new one does
    expect((await passwordProof(request, me.email)).status).toBe(401);
    expect(
      (await signInWithPassword(request, me.email, "a brand new one")).status,
    ).toBe(200);

    // It didn't sign anyone in, ended the old sessions, and the unlock is gone with a rotation owed
    expect((await body(reset)).token).toBeUndefined();
    expect((await me.api("/me")).status).toBe(401);
    const [keys] = await services.db.primary
      .select({ rotationPending: accountKey.rotationPending })
      .from(accountKey)
      .where(eq(accountKey.userId, me.userId));
    expect(keys?.rotationPending).toBe(true);
    const sessions = await services.db.primary
      .select()
      .from(session)
      .where(eq(session.userId, me.userId));
    expect(sessions).toHaveLength(1);
    const audit = await services.db.primary
      .select({ action: auditEvent.action })
      .from(auditEvent)
      .where(eq(auditEvent.targetId, me.userId));
    expect(audit.map((row) => row.action)).toContain("password.unlock_remove");
  });

  test("changing the password removes it and moves the keys on, as a reset does", async () => {
    const me = await readyAccount(server);
    await putPasswordUnlock(me);

    // The person proves the old password and registers a new one
    const { proof } = await passwordProof(request, me.email);
    const changed = await request("/api/auth/change-password", {
      method: "POST",
      headers: { authorization: `Bearer ${me.token}` },
      json: {
        currentPassword: proof,
        newPassword: (await registerPassword(request, "another new one")).value,
      },
    });
    expect(changed.status).toBe(200);

    // The old password's unlock is gone and a rotation is owed; this device still works
    expect((await me.api("/keys/password")).status).toBe(404);
    expect((await body(await me.api("/keys"))).rotationPending).toBe(true);
  });

  test("a device can remove one it can't verify, which moves the keys on", async () => {
    const me = await readyAccount(server);
    await putPasswordUnlock(me);
    expect((await me.api("/keys/password", { method: "DELETE" })).status).toBe(
      204,
    );
    expect((await me.api("/keys/password")).status).toBe(404);
    expect((await body(await me.api("/keys"))).rotationPending).toBe(true);
  });
});

// ---------- Privacy ---------- //

test("records, export keys, proofs and wraps never reach a log line or the audit log", async () => {
  const output = lines.join("");
  const audit = JSON.stringify(
    await services.db.primary.select().from(auditEvent),
  );
  expect(secrets.length).toBeGreaterThan(5);
  for (const secret of secrets) {
    expect(output).not.toContain(secret);
    expect(audit).not.toContain(secret);
  }
});
