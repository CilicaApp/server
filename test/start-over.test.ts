import { afterAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { SYSTEM } from "../src/audit/audit-log.ts";
import {
  accountKey,
  auditEvent,
  device,
  recoveryWrap,
  session,
  space,
  spaceMember,
  user,
} from "../src/db/schema/index.ts";
import { ROLE } from "../src/crypto/signatures.ts";
import type { Email } from "../src/email/mailer.ts";
import { FRESH_SIGN_IN_MS } from "../src/keys/reset.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import {
  b64,
  certifiedDevice,
  grant,
  random,
  signingKey,
} from "./support/client-keys.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import { startRealtime } from "./support/realtime.ts";
import { addMember, share } from "./support/sharing.ts";

const server = await createTestServer();
const { services, request } = server;
const realtime = startRealtime(server);
afterAll(async () => {
  await realtime.stop();
  await services.close();
});

// Emails are collected instead of sent
const sent: Email[] = [];
services.outbox.send = async (email: Email) => {
  sent.push(email);
};

const PASSWORD = "correct horse battery";

/** An account with encryption set up from one device, and a token for that device's session. */
async function accountWithKeys() {
  const email = uniqueEmail();
  const userId = (
    await services.accounts.provision(
      {
        email,
        name: "Start over",
        password: (await registerPassword(request, PASSWORD)).value,
      },
      SYSTEM,
    )
  ).id;
  const signIn = async () =>
    (await signInWithPassword(request, email, PASSWORD)).headers.get(
      "set-auth-token",
    )!;
  const token = await signIn();
  const key = await signingKey();
  const first = await certifiedDevice(userId, key, "Lost Mac");
  const spaceId = Bun.randomUUIDv7();
  const setUp = await api("/keys", token, {
    method: "POST",
    json: {
      signPk: b64(key.publicKey),
      encPk: b64(random(32)),
      recoveryWrap: b64(random(120)),
      device: first.json,
      personalSpace: {
        id: spaceId,
        grant: await grant(first.key, first.json.id, spaceId, 0, userId),
      },
    },
  });
  expect(setUp.status).toBe(201);
  return { email, userId, token, spaceId, signIn };
}

/** Calls the API as a session. */
function api(
  path: string,
  token: string,
  init: RequestInit & { json?: unknown } = {},
) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return request(`/api/v1${path}`, { ...init, headers });
}

/** Makes every session of `userId` look as if it signed in longer ago than starting over allows. */
async function ageSessions(userId: string) {
  await services.db.primary
    .update(session)
    .set({ signedInAt: new Date(Date.now() - FRESH_SIGN_IN_MS - 60_000) })
    .where(eq(session.userId, userId));
}

describe("starting over", () => {
  test("says what could still unlock the account", async () => {
    const { token } = await accountWithKeys();
    const check = await body(await api("/keys/start-over", token));
    expect(check.hasKeys).toBe(true);
    expect(check.fresh).toBe(true);
    expect(check.unlockingPasskeys).toBe(0);
    expect(check.devices).toHaveLength(1);
    expect(check.devices[0].name).toBe("Lost Mac");
    // Names and dates only: no keys or certificates
    expect(check.devices[0].signPk).toBeUndefined();
  });

  test("needs a recent sign-in", async () => {
    const { userId, token } = await accountWithKeys();
    await ageSessions(userId);
    expect((await body(await api("/keys/start-over", token))).fresh).toBe(
      false,
    );
    const refused = await api("/keys/start-over", token, {
      method: "POST",
      json: { confirm: "start over" },
    });
    expect(refused.status).toBe(403);
    expect((await body(refused)).error.code).toBe("sign_in_again");
    const [keys] = await services.db.primary
      .select()
      .from(accountKey)
      .where(eq(accountKey.userId, userId));
    expect(keys).toBeDefined();
  });

  test("needs the phrase typed", async () => {
    const { token } = await accountWithKeys();
    const refused = await api("/keys/start-over", token, {
      method: "POST",
      json: { confirm: "yes" },
    });
    expect(refused.status).toBe(400);
    expect((await body(refused)).error.code).toBe("confirm");
  });

  test("deletes the keys, devices and notes, keeps the account, ends other sessions and emails", async () => {
    const { email, userId, token, spaceId, signIn } = await accountWithKeys();
    const other = await signIn();
    const before = sent.length;

    const done = await api("/keys/start-over", token, {
      method: "POST",
      json: { confirm: " Start Over " },
    });
    expect(done.status).toBe(200);

    // Encrypted things are gone
    const db = services.db.primary;
    expect(
      await db.select().from(accountKey).where(eq(accountKey.userId, userId)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(recoveryWrap)
        .where(eq(recoveryWrap.userId, userId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(device).where(eq(device.userId, userId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(space).where(eq(space.id, spaceId)),
    ).toHaveLength(0);

    // This session can set up again; the other one is signed out
    const directory = await body(await api("/keys", token));
    expect(directory.account).toBeNull();
    expect((await api("/keys", other)).status).toBe(401);

    // Devices that pinned the old keys can tell why they're gone
    expect(Date.parse(directory.startedOverAt)).toBeGreaterThan(
      Date.now() - 60_000,
    );

    // Recorded and emailed
    const [entry] = await db
      .select()
      .from(auditEvent)
      .where(
        and(
          eq(auditEvent.targetId, userId),
          eq(auditEvent.action, "keys.start_over"),
        ),
      );
    expect(entry).toBeDefined();
    const mail = sent.slice(before);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toBe(email);
    expect(mail[0]!.text).toContain("Start over");

    // Nothing left to start over
    const again = await api("/keys/start-over", token, {
      method: "POST",
      json: { confirm: "start over" },
    });
    expect(again.status).toBe(409);
  });
});

describe("leaving shared notes with the old keys", () => {
  /** An owner sharing a note with `member`, who has a socket open; returns the note's space. */
  async function sharedWith(member: ReadyAccount) {
    const owner = await readyAccount(server);
    const spaceId = await share(owner);
    await addMember(owner, spaceId, member, ROLE.editor);
    return spaceId;
  }

  /** Whether the shared space owes a new key, and whether `userId` is still in it. */
  async function standing(spaceId: string, userId: string) {
    const db = services.db.primary;
    const [row] = await db
      .select({ rotationNeeded: space.rotationNeeded })
      .from(space)
      .where(eq(space.id, spaceId));
    const members = await db
      .select()
      .from(spaceMember)
      .where(
        and(eq(spaceMember.spaceId, spaceId), eq(spaceMember.userId, userId)),
      );
    return { rotationNeeded: row?.rotationNeeded, member: members.length > 0 };
  }

  test("starting over takes the person out, owes a new key and closes their sockets", async () => {
    const member = await readyAccount(server);
    const spaceId = await sharedWith(member);
    const socket = await realtime.connect(member.api);
    expect(await standing(spaceId, member.userId)).toEqual({
      rotationNeeded: false,
      member: true,
    });

    const done = await member.api("/keys/start-over", {
      method: "POST",
      json: { confirm: "start over" },
    });
    expect(done.status).toBe(200);
    expect(await standing(spaceId, member.userId)).toEqual({
      rotationNeeded: true,
      member: false,
    });
    for (let i = 0; i < 100 && socket.closed() === null; i++)
      await Bun.sleep(20);
    expect(socket.closed()).toBe(4403);
  });

  test("deleting the account owes a new key in the shared notes they were in", async () => {
    const member = await readyAccount(server);
    const spaceId = await sharedWith(member);
    services.purge.registerWorker(async () => {});

    await services.purge.schedule(member.userId, SYSTEM);
    services.queue.start();
    try {
      for (let i = 0; i < 250; i++) {
        const [left] = await services.db.primary
          .select({ id: user.id })
          .from(user)
          .where(eq(user.id, member.userId));
        if (!left) break;
        await Bun.sleep(20);
      }
    } finally {
      await services.queue.stop();
    }
    expect(await standing(spaceId, member.userId)).toEqual({
      rotationNeeded: true,
      member: false,
    });
  });
});
