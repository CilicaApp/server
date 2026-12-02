import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { KIND } from "../src/crypto/envelope.ts";
import type { Connection } from "../src/realtime/realtime.ts";
import {
  ClientFrameSchema,
  PushRequestSchema,
  type ServerFrame,
  ServerFrameSchema,
} from "../src/proto/cilica/sync/v1/sync_pb.ts";
import { body, createTestServer } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import { envelope } from "./support/client-keys.ts";

const server = await createTestServer();
const { services } = server;

// A real listener, wired the way main.ts does it
const listener = Bun.serve<Connection>({
  port: 0,
  websocket: services.realtime.handlers,
  fetch(request, bun) {
    if (new URL(request.url).pathname === "/api/v1/realtime")
      return services.realtime.upgrade(request, bun);
    return server.app.hono.fetch(request, bun);
  },
});
services.realtime.attach(listener);
afterAll(async () => {
  await listener.stop(true);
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

/** Opens a socket with a fresh ticket and collects the frames it receives. */
async function connect() {
  const { ticket } = await body(
    await me.api("/realtime/ticket", { method: "POST" }),
  );
  const socket = new WebSocket(
    `ws://localhost:${listener.port}/api/v1/realtime?ticket=${ticket}`,
  );
  socket.binaryType = "arraybuffer";
  const frames: ServerFrame[] = [];
  socket.onmessage = (event) =>
    frames.push(
      fromBinary(ServerFrameSchema, new Uint8Array(event.data as ArrayBuffer)),
    );
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const send = (
    frame: Parameters<typeof create<typeof ClientFrameSchema>>[1],
  ) =>
    socket.send(toBinary(ClientFrameSchema, create(ClientFrameSchema, frame)));
  const waitFor = async (match: (frame: ServerFrame) => boolean) => {
    for (let tries = 0; tries < 100; tries++) {
      const found = frames.find(match);
      if (found) return found;
      await Bun.sleep(20);
    }
    throw new Error("frame never arrived");
  };
  return { socket, frames, send, waitFor };
}

describe("realtime", () => {
  test("a ticket opens one connection, once", async () => {
    const { ticket } = await body(
      await me.api("/realtime/ticket", { method: "POST" }),
    );
    const open = (value: string) =>
      new Promise<boolean>((resolve) => {
        const socket = new WebSocket(
          `ws://localhost:${listener.port}/api/v1/realtime?ticket=${value}`,
        );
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

  test("removing a device closes its open connections", async () => {
    // A second account, so removing its device leaves the shared one alone
    const other = await readyAccount(server);
    const { ticket } = await body(
      await other.api("/realtime/ticket", { method: "POST" }),
    );
    const socket = new WebSocket(
      `ws://localhost:${listener.port}/api/v1/realtime?ticket=${ticket}`,
    );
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
    });
    expect(removed.status).toBe(200);
    expect(await closed).toBe(4403);
  });
});
