import {
  create,
  fromBinary,
  type MessageInitShape,
  toBinary,
} from "@bufbuild/protobuf";
import type { Server, ServerWebSocket } from "bun";
import { z } from "zod";
import { KIND, readEnvelopeHeader } from "../crypto/envelope.ts";
import { deriveKey, hmacHex, safeEqual } from "../crypto/secret-box.ts";
import { HttpError } from "../http/errors.ts";
import type { Logger } from "../logger.ts";
import {
  type ClientFrame,
  ClientFrameSchema,
  ServerFrameSchema,
} from "../proto/cilica/sync/v1/sync_pb.ts";
import type { Sync } from "../sync/sync.ts";
import type { Hub } from "./hub.ts";

// ---------- Limits ---------- //

/** How long a connection ticket stays valid. */
const TICKET_MS = 60_000;

/** Most topics one connection may follow. */
const MAX_TOPICS = 2000;

/** Frames per second a connection may send before it's slowed down. */
const FRAMES_PER_SECOND = 50;

/** Largest frame accepted from a client. */
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

/** Largest presence envelope relayed. */
const MAX_PRESENCE_BYTES = 16 * 1024;

const uuid = z.uuid();

// ---------- Types ---------- //

/** Per-connection state. */
export interface Connection {
  userId: string;
  deviceId: string;
  topics: Set<string>;
  /** Token bucket for frame rate limiting. */
  allowance: number;
  lastFrameAt: number;
}

/** One server message, in the shape `create` accepts. */
type ServerMessage = MessageInitShape<typeof ServerFrameSchema>["message"];

/** Topic names. */
const topic = {
  space: (id: string) => `space:${id}`,
  doc: (id: string) => `doc:${id}`,
  user: (id: string) => `user:${id}`,
};

// ---------- Realtime ---------- //

/**
 * Live updates over WebSockets (plan §9, Realtime). A device opens one connection, subscribes to
 * the spaces and notes it has open, and from then on gets every committed update, change notice
 * and presence message for them as it happens. It can also append updates over the socket for the
 * lowest latency; they go through the same checks as HTTP pushes.
 *
 * Connections are opened with a short-lived ticket from `/api/v1/realtime/ticket`, so browsers,
 * which can't set headers on WebSockets, work the same as the desktop app.
 */
export class Realtime {
  private readonly connections = new Set<ServerWebSocket<Connection>>();

  private constructor(
    private readonly sync: Sync,
    private readonly hub: Hub,
    private readonly logger: Logger,
    private readonly ticketKey: Uint8Array<ArrayBuffer>,
  ) {
    // Every committed push reaches subscribers, wherever it was made
    sync.onPush((event) => {
      void this.hub.publish(
        topic.space(event.spaceId),
        frame({
          case: "spaceChanged",
          value: { spaceId: event.spaceId, change: BigInt(event.change) },
        }),
      );
      for (const doc of event.docs) {
        const updates = doc.updates.map((update) => ({
          seq: BigInt(update.seq),
          envelope: update.envelope,
        }));
        void this.hub.publish(
          topic.doc(doc.docId),
          frame({ case: "updates", value: { docId: doc.docId, updates } }),
        );
      }
    });
  }

  /** Builds the realtime service, deriving the ticket key from the master key. */
  static async create(
    sync: Sync,
    hub: Hub,
    logger: Logger,
    masterKey: Uint8Array<ArrayBuffer>,
  ): Promise<Realtime> {
    return new Realtime(
      sync,
      hub,
      logger,
      await deriveKey(masterKey, "realtime-tickets"),
    );
  }

  /** Attaches the node's server so the hub can deliver to local sockets. */
  attach(server: Server<Connection>): void {
    this.hub.attach(server as Server<unknown>);
  }

  /** Tells a person's devices their plan or features changed. */
  async entitlementsChanged(userId: string): Promise<void> {
    await this.hub.publish(
      topic.user(userId),
      frame({ case: "entitlementsChanged", value: {} }),
    );
  }

  // ---------- Tickets ---------- //

  /** A ticket that lets this device open one connection within the next minute. */
  ticket(userId: string, deviceId: string): string {
    const body = `${userId}.${deviceId}.${Date.now() + TICKET_MS}`;
    return `${Buffer.from(body).toString("base64url")}.${hmacHex(this.ticketKey, body)}`;
  }

  /** Reads a ticket, or returns `null` if it's forged or expired. */
  private readTicket(
    ticket: string,
  ): { userId: string; deviceId: string } | null {
    const [encoded, mac] = ticket.split(".");
    if (!encoded || !mac) return null;
    const body = Buffer.from(encoded, "base64url").toString();
    if (!safeEqual(mac, hmacHex(this.ticketKey, body))) return null;
    const [userId, deviceId, expires] = body.split(".");
    if (!userId || !deviceId || Number(expires) < Date.now()) return null;
    return { userId, deviceId };
  }

  /**
   * Upgrades a request to a WebSocket if its ticket is valid. Returns a response for refusals,
   * or `undefined` when the upgrade happened.
   */
  upgrade(request: Request, server: Server<Connection>): Response | undefined {
    const who = this.readTicket(
      new URL(request.url).searchParams.get("ticket") ?? "",
    );
    if (!who)
      return new Response(
        "This connection link has expired. Ask for a new one.",
        { status: 401 },
      );
    const upgraded = server.upgrade(request, {
      data: {
        ...who,
        topics: new Set<string>(),
        allowance: FRAMES_PER_SECOND,
        lastFrameAt: Date.now(),
      },
    });
    return upgraded
      ? undefined
      : new Response("Open this address as a WebSocket.", { status: 426 });
  }

  // ---------- Socket handlers ---------- //

  /** The handler object for `Bun.serve({ websocket })`. */
  get handlers() {
    return {
      maxPayloadLength: MAX_FRAME_BYTES,
      backpressureLimit: 8 * 1024 * 1024,
      closeOnBackpressureLimit: true,
      idleTimeout: 120,
      sendPings: true,
      open: (ws: ServerWebSocket<Connection>) => {
        this.connections.add(ws);
        void this.join(ws, topic.user(ws.data.userId));
      },
      message: (ws: ServerWebSocket<Connection>, message: string | Buffer) => {
        void this.receive(ws, message);
      },
      close: (ws: ServerWebSocket<Connection>) => {
        this.connections.delete(ws);
        for (const name of ws.data.topics) void this.hub.release(name);
        ws.data.topics.clear();
      },
    };
  }

  /** Asks every connection to reconnect elsewhere, spread over a few seconds, then closes them. */
  async drain(): Promise<void> {
    for (const ws of this.connections) {
      ws.send(
        frame({
          case: "goingAway",
          value: { retryAfterMs: Math.floor(Math.random() * 5000) },
        }),
      );
      ws.close(1001, "Server restarting");
    }
    await this.hub.close();
  }

  /** Handles one frame from a device. */
  private async receive(
    ws: ServerWebSocket<Connection>,
    message: string | Buffer,
  ): Promise<void> {
    // Binary protobuf only, at a sane rate
    if (typeof message === "string")
      return this.fail(ws, 0, "bad_frame", "Send binary frames.");
    if (!this.allow(ws.data))
      return this.fail(
        ws,
        0,
        "rate_limited",
        "Too many messages. Slow down and try again.",
      );
    let incoming: ClientFrame;
    try {
      incoming = fromBinary(ClientFrameSchema, new Uint8Array(message));
    } catch {
      return this.fail(ws, 0, "bad_frame", "That message couldn't be read.");
    }

    const ref = incoming.ref;
    try {
      switch (incoming.message.case) {
        // Follow spaces and notes, after checking access to each
        case "subscribe": {
          const { spaceIds, docIds } = incoming.message.value;
          if (
            ws.data.topics.size + spaceIds.length + docIds.length >
            MAX_TOPICS
          )
            throw HttpError.badRequest("Following too many notes at once.");
          for (const spaceId of spaceIds) {
            await this.sync.assertReadable(ws.data.userId, checkId(spaceId));
            await this.join(ws, topic.space(spaceId.toLowerCase()));
          }
          for (const docId of docIds) {
            await this.sync.readableDocSpace(ws.data.userId, checkId(docId));
            await this.join(ws, topic.doc(docId.toLowerCase()));
          }
          return this.send(ws, { case: "ack", value: { ref } });
        }

        // Stop following
        case "unsubscribe": {
          const { spaceIds, docIds } = incoming.message.value;
          for (const name of [
            ...spaceIds.map((id) => topic.space(id)),
            ...docIds.map((id) => topic.doc(id)),
          ])
            this.leave(ws, name.toLowerCase());
          return this.send(ws, { case: "ack", value: { ref } });
        }

        // Append updates through the same checks as an HTTP push
        case "append": {
          const { docId, envelopes } = incoming.message.value;
          const header = envelopes[0] ? readEnvelopeHeader(envelopes[0]) : null;
          if (!header)
            throw HttpError.badRequest("An update couldn't be read.");
          const result = await this.sync.push(
            { userId: ws.data.userId, deviceId: ws.data.deviceId },
            header.spaceId,
            [],
            [{ docId: checkId(docId), envelopes }],
          );
          const appended = result.docs[0]!;
          return this.send(ws, {
            case: "ack",
            value: {
              ref,
              append: {
                docId: appended.docId,
                firstSeq: BigInt(appended.firstSeq),
                lastSeq: BigInt(appended.lastSeq),
              },
            },
          });
        }

        // Relay presence to others following the note; it's never stored
        case "presence": {
          const { docId, envelope } = incoming.message.value;
          const name = topic.doc(checkId(docId));
          if (!ws.data.topics.has(name))
            throw HttpError.forbidden(
              "Follow this note before sharing presence in it.",
            );
          const header = readEnvelopeHeader(envelope);
          if (
            envelope.byteLength > MAX_PRESENCE_BYTES ||
            header?.kind !== KIND.presence ||
            header.objectId !== docId.toLowerCase() ||
            header.authorDeviceId !== ws.data.deviceId
          ) {
            throw HttpError.badRequest("That presence message isn't valid.");
          }
          void this.hub.publish(
            name,
            frame({ case: "presence", value: { docId, envelope } }),
          );
          return;
        }

        case "ping":
          return this.send(ws, { case: "pong", value: {} });

        default:
          throw HttpError.badRequest("Unknown message.");
      }
    } catch (error) {
      // Refusals go back to the device; anything else is logged and reported generically
      if (error instanceof HttpError)
        return this.fail(ws, ref, error.code, error.message);
      this.logger.error("realtime frame failed", { error });
      return this.fail(
        ws,
        ref,
        "internal",
        "Something went wrong on the server. Your changes will sync again shortly.",
      );
    }
  }

  // ---------- Helpers ---------- //

  /** Subscribes a socket to a topic locally and through the hub. */
  private async join(
    ws: ServerWebSocket<Connection>,
    name: string,
  ): Promise<void> {
    if (ws.data.topics.has(name)) return;
    ws.data.topics.add(name);
    ws.subscribe(name);
    await this.hub.retain(name);
  }

  /** Unsubscribes a socket from a topic. */
  private leave(ws: ServerWebSocket<Connection>, name: string): void {
    if (!ws.data.topics.delete(name)) return;
    ws.unsubscribe(name);
    void this.hub.release(name);
  }

  /** Token-bucket rate limit: refills at `FRAMES_PER_SECOND`, bursts up to the same. */
  private allow(connection: Connection): boolean {
    const now = Date.now();
    connection.allowance = Math.min(
      FRAMES_PER_SECOND,
      connection.allowance +
        ((now - connection.lastFrameAt) / 1000) * FRAMES_PER_SECOND,
    );
    connection.lastFrameAt = now;
    if (connection.allowance < 1) return false;
    connection.allowance -= 1;
    return true;
  }

  private send(ws: ServerWebSocket<Connection>, message: ServerMessage): void {
    ws.send(frame(message));
  }

  private fail(
    ws: ServerWebSocket<Connection>,
    ref: number,
    code: string,
    message: string,
  ): void {
    this.send(ws, { case: "error", value: { ref, code, message } });
  }

  /** How many sockets this node holds, for metrics. */
  get connectionCount(): number {
    return this.connections.size;
  }
}

/** Encodes a server frame. */
function frame(message: ServerMessage): Uint8Array {
  return toBinary(ServerFrameSchema, create(ServerFrameSchema, { message }));
}

/** Validates a UUID from a frame. */
function checkId(value: string): string {
  if (!uuid.safeParse(value).success)
    throw HttpError.badRequest("An id in that message isn't valid.");
  return value.toLowerCase();
}
