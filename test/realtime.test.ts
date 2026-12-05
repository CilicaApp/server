import { create, toBinary } from "@bufbuild/protobuf";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { KIND } from "../src/crypto/envelope.ts";
import { Tickets } from "../src/crypto/tickets.ts";
import { session } from "../src/db/schema/index.ts";
import { LocalLimiter } from "../src/limits/limiter.ts";
import { PushRequestSchema } from "../src/proto/cilica/sync/v1/sync_pb.ts";
import { body, createTestServer } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import { envelope, removalStatement } from "./support/client-keys.ts";
import { startRealtime } from "./support/realtime.ts";

const server = await createTestServer();
const { services } = server;

// A real listener, wired the way main.ts does it
const realtime = startRealtime(server);
const { listener } = realtime;
afterAll(async () => {
  await realtime.stop();
  await services.close();
});

let me: ReadyAccount;
let docId: string;
beforeAll(async () => {
  me = await readyAccount(server);
  docId = Bun.randomUUIDv7();

  // The note must exist before anyone can follow it
  const first = envelope({
    kind: KIND.docUpdate,
    spaceId: me.spaceId,
    epoch: 0,
    objectId: docId,
    deviceId: me.deviceId,
  });
  await me.api("/sync/push", {
    method: "POST",
    headers: { "content-type": "application/x-protobuf" },
    body: toBinary(
      PushRequestSchema,
      create(PushRequestSchema, {
        spaceId: me.spaceId,
        docs: [{ docId, envelopes: [first] }],
      }),
    ),
  });
});

/** Opens a socket as `me` with a fresh ticket and collects the frames it receives. */
const connect = () => realtime.connect(me.api);

describe("realtime", () => {
  test("a ticket opens one connection, once", async () => {
    const { ticket } = await body(
      await me.api("/realtime/ticket", { method: "POST" }),
    );
    const open = (value: string) =>
      new Promise<boolean>((resolve) => {
        const socket = new WebSocket(realtime.address(value));
        socket.onopen = () => {
          socket.close();
          resolve(true);
        };
        socket.onerror = () => resolve(false);
      });
    expect(await open(ticket)).toBeTrue();
    expect(await open(ticket)).toBeFalse();

    // Spelling it differently doesn't make it a new ticket
    expect(await open(`${ticket}.a`)).toBeFalse();
    expect(await open(`${ticket}.b`)).toBeFalse();
    const reused = await fetch(
      `http://localhost:${listener.port}/api/v1/realtime?ticket=${ticket}`,
    );
    expect(reused.status).toBe(401);
  });

  test("tickets asked for in the same millisecond are different, and each opens once", async () => {
    // Fixed clock: without a nonce these would be the same ticket, and the second would be spent
    const holder = { userId: me.userId, deviceId: me.deviceId, sessionId: "s" };
    const tickets = await Tickets.create(
      crypto.getRandomValues(new Uint8Array(32)),
      "realtime-tickets",
      new LocalLimiter(),
    );
    const now = Date.now;
    const fixed = now();
    Date.now = () => fixed;
    const first = tickets.issue(holder);
    const second = tickets.issue(holder);
    Date.now = now;

    expect(first).not.toBe(second);
    expect(await tickets.redeem(first)).not.toBeNull();
    expect(await tickets.redeem(second)).not.toBeNull();
    expect(await tickets.redeem(second)).toBeNull();
  });

  test("a forged ticket can't open a connection", async () => {
    const response = await fetch(
      `http://localhost:${listener.port}/api/v1/realtime?ticket=forged.ticket`,
    );
    expect(response.status).toBe(401);
  });

  test("followers get updates pushed over HTTP and presence from other connections", async () => {
    const a = await connect();
    const b = await connect();
    a.send({
      ref: 1,
      message: {
        case: "subscribe",
        value: { spaceIds: [me.spaceId], docIds: [docId] },
      },
    });
    b.send({
      ref: 2,
      message: { case: "subscribe", value: { docIds: [docId] } },
    });
    await a.waitFor(
      (frame) => frame.message.case === "ack" && frame.message.value.ref === 1,
    );
    await b.waitFor(
      (frame) => frame.message.case === "ack" && frame.message.value.ref === 2,
    );

    // An HTTP push reaches both
    const update = envelope({
      kind: KIND.docUpdate,
      spaceId: me.spaceId,
      epoch: 0,
      objectId: docId,
      deviceId: me.deviceId,
    });
    await me.api("/sync/push", {
      method: "POST",
      headers: { "content-type": "application/x-protobuf" },
      body: toBinary(
        PushRequestSchema,
        create(PushRequestSchema, {
          spaceId: me.spaceId,
          docs: [{ docId, envelopes: [update] }],
        }),
      ),
    });
    await a.waitFor((frame) => frame.message.case === "spaceChanged");
    const updates = await b.waitFor(
      (frame) => frame.message.case === "updates",
    );
    expect(
      updates.message.case === "updates" &&
        updates.message.value.updates[0]?.seq,
    ).toBe(2n);

    // Appending over the socket is acknowledged with its sequence number
    const live = envelope({
      kind: KIND.docUpdate,
      spaceId: me.spaceId,
      epoch: 0,
      objectId: docId,
      deviceId: me.deviceId,
    });
    a.send({
      ref: 3,
      message: { case: "append", value: { docId, envelopes: [live] } },
    });
    const ack = await a.waitFor(
      (frame) => frame.message.case === "ack" && frame.message.value.ref === 3,
    );
    expect(
      ack.message.case === "ack" && ack.message.value.append?.firstSeq,
    ).toBe(3n);

    // Presence is relayed, never stored
    const presence = envelope({
      kind: KIND.presence,
      spaceId: me.spaceId,
      epoch: 0,
      objectId: docId,
      deviceId: me.deviceId,
    });
    a.send({
      ref: 4,
      message: { case: "presence", value: { docId, envelope: presence } },
    });
    await b.waitFor((frame) => frame.message.case === "presence");

    a.socket.close();
    b.socket.close();
  });

  test("following a note you can't read is refused", async () => {
    const c = await connect();
    c.send({
      ref: 9,
      message: { case: "subscribe", value: { docIds: [Bun.randomUUIDv7()] } },
    });
    const error = await c.waitFor((frame) => frame.message.case === "error");
    expect(error.message.case === "error" && error.message.value.code).toBe(
      "not_found",
    );
    c.socket.close();
  });

  test("signing out closes the connections that session opened", async () => {
    const other = await readyAccount(server);
    const socket = await realtime.connect(other.api);
    const signedOut = await server.request("/api/auth/sign-out", {
      method: "POST",
      headers: { authorization: `Bearer ${other.token}` },
      json: {},
    });
    expect(signedOut.status).toBe(200);
    await closedWith(socket, 4403);
  });

  test("suspending an account closes its connections", async () => {
    const other = await readyAccount(server);
    const socket = await realtime.connect(other.api);
    await services.accounts.suspend(other.userId, "Testing", SYSTEM);
    await closedWith(socket, 4403);
  });

  test("a socket whose session ended out of sight closes on its next message", async () => {
    // The session goes without a word to realtime, as an expiry would
    const other = await readyAccount(server);
    const socket = await realtime.connect(other.api);
    await services.db.primary
      .delete(session)
      .where(eq(session.userId, other.userId));
    socket.send({ ref: 1, message: { case: "ping", value: {} } });
    await closedWith(socket, 4403);
    expect(socket.frames.some((f) => f.message.case === "pong")).toBe(false);
  });

  test("removing a device closes its open connections", async () => {
    // A second account, so removing its device leaves the shared one alone
    const other = await readyAccount(server);
    const { ticket } = await body(
      await other.api("/realtime/ticket", { method: "POST" }),
    );
    const socket = new WebSocket(realtime.address(ticket));
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    const closed = new Promise<number>((resolve) => {
      socket.onclose = (event) => resolve(event.code);
    });

    // Removing it ends the connection rather than waiting for it to drop
    const removed = await other.api(`/devices/${other.deviceId}`, {
      method: "DELETE",
      json: await removalStatement(
        other.deviceKey,
        other.deviceId,
        other.userId,
        other.deviceId,
      ),
    });
    expect(removed.status).toBe(200);
    expect(await closed).toBe(4403);
  });
});

/** Waits for a socket to close, and checks it closed with `code`. */
async function closedWith(
  socket: Awaited<ReturnType<typeof realtime.connect>>,
  code: number,
): Promise<void> {
  for (let i = 0; i < 100 && socket.closed() === null; i++) await Bun.sleep(20);
  expect(socket.closed()).toBe(code);
}
