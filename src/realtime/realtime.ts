import {
  create,
  fromBinary,
  type MessageInitShape,
  toBinary,
} from "@bufbuild/protobuf";
import type { Server, ServerWebSocket } from "bun";
import { z } from "zod";
import { KIND, readEnvelopeHeader } from "../crypto/envelope.ts";
import { ROLE } from "../crypto/signatures.ts";
import { Tickets } from "../crypto/tickets.ts";
import { HttpError } from "../http/errors.ts";
import type { Keys } from "../keys/keys.ts";
import type { Limiter } from "../limits/limiter.ts";
import type { Logger } from "../logger.ts";
import {
  type ClientFrame,
  ClientFrameSchema,
  ServerFrameSchema,
} from "../proto/cilica/sync/v1/sync_pb.ts";
import type { LinkAccess } from "../sharing/links.ts";
import type { SpaceAccess, Sync, SyncActor } from "../sync/sync.ts";
import type { WebEditorAccess } from "../web-editor/access.ts";
import type { Hub, Revocation } from "./hub.ts";

// ---------- Limits ---------- //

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
  /** Tells realtime sockets apart from the other kinds served by the same listener. */
  kind: "realtime";
  /** The account, or `null` for someone using a link. */
  userId: string | null;
  /** The device, or for a link session the guest (or anonymous viewer) id. */
  deviceId: string;
  /** The session a device's socket was opened with; `null` for a link session. */
  sessionId: string | null;
  /** The device is a browser, held to the web editor's access on every frame. */
  browser: boolean;
  /** The link a link session came through. */
  linkId: string | null;
  /** A link session with a guest key, which may write and share presence. */
  guest: boolean;
  topics: Set<string>;
  /** The space each followed note belongs to, so revoked access can be applied. */
  docSpaces: Map<string, string>;
  /** Token bucket for frame rate limiting. */
  allowance: number;
  lastFrameAt: number;
}

/** One server message, in the shape `create` accepts. */
type ServerMessage = MessageInitShape<typeof ServerFrameSchema>["message"];

/** Close code for a connection whose access ended. */
const ACCESS_ENDED = 4403;

/** Close reason for a device's socket whose session ended or no longer counts. */
const SIGNED_OUT = "This device was signed out";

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
  /** Whether presence may be relayed in a space; set by sharing (the owner's plan and the server). */
  private presenceAllowed: (access: SpaceAccess) => Promise<boolean> =
    async () => true;

  private constructor(
    private readonly sync: Sync,
    private readonly hub: Hub,
    private readonly logger: Logger,
    private readonly tickets: Tickets,
    private readonly links: LinkAccess,
    private readonly webEditor: Pick<WebEditorAccess, "require">,
    private readonly devices: Pick<Keys, "stillSignedIn">,
  ) {
    // Revoked access, from this node or another, ends here too
    hub.onControl((message) => this.applyRevocation(message));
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

  /**
   * Builds the realtime service, deriving the ticket key from the master key. `webEditor` decides
   * what a browser's socket may still reach, and `devices` whether a device is still signed in,
   * frame by frame.
   */
  static async create(
    sync: Sync,
    hub: Hub,
    logger: Logger,
    masterKey: Uint8Array<ArrayBuffer>,
    links: LinkAccess,
    limiter: Limiter,
    webEditor: Pick<WebEditorAccess, "require">,
    devices: Pick<Keys, "stillSignedIn">,
  ): Promise<Realtime> {
    return new Realtime(
      sync,
      hub,
      logger,
      await Tickets.create(masterKey, "realtime-tickets", limiter),
      links,
      webEditor,
      devices,
    );
  }

  /** Sets who may share presence where (sharing decides from the server and the owner's plan). */
  setPresencePolicy(policy: (access: SpaceAccess) => Promise<boolean>): void {
    this.presenceAllowed = policy;
  }

  /** Tells a person's devices that what's shared with them changed. */
  async sharesChanged(userId: string): Promise<void> {
    await this.hub.publish(
      topic.user(userId),
      frame({ case: "sharesChanged", value: {} }),
    );
  }

  /**
   * Ends live access that was taken away, on every node: a member's (or everyone's) in a space,
   * every session through a link, every connection of a removed device, or every connection
   * opened with a session that ended. The server's own checks already refuse them; this stops what
   * is still subscribed.
   */
  async revoke(message: Revocation): Promise<void> {
    await this.hub.control(message);
  }

  /** Applies a revocation to this node's sockets. */
  private applyRevocation(message: Revocation): void {
    for (const ws of this.connections) {
      // A link turned off closes every session through it
      if ("linkId" in message) {
        if (ws.data.linkId === message.linkId)
          ws.close(ACCESS_ENDED, "This link was turned off");
        continue;
      }

      // A removed device loses every connection it has
      if ("deviceId" in message) {
        if (!ws.data.linkId && ws.data.deviceId === message.deviceId)
          ws.close(ACCESS_ENDED, "This device was removed from the account");
        continue;
      }

      // A session that ended (signed out, revoked, suspended, password reset) closes its sockets
      if ("sessionId" in message) {
        if (ws.data.sessionId === message.sessionId)
          ws.close(ACCESS_ENDED, SIGNED_OUT);
        continue;
      }

      // Leaving a space drops its topics, for one member or for everyone
      if (message.userId !== undefined && ws.data.userId !== message.userId)
        continue;
      if (ws.data.linkId && message.userId !== undefined) continue;
      const names = [topic.space(message.spaceId)];
      for (const [name, spaceId] of ws.data.docSpaces)
        if (spaceId === message.spaceId) names.push(name);
      if (ws.data.linkId) {
        ws.close(ACCESS_ENDED, "This note is no longer shared");
        continue;
      }
      for (const name of names) this.leave(ws, name);
    }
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

  /**
   * A ticket that lets this device, or link session, open one connection within the next minute.
   * A device's ticket names the session it asked with (`sessionId`), so the socket lasts only as
   * long as that session; a browser's says so, so its socket is held to the web editor's access.
   */
  ticket(actor: SyncActor, sessionId?: string): string {
    return this.tickets.issue({
      userId: Holder.encode(actor),
      deviceId: actor.deviceId,
      sessionId: actor.link ? null : (sessionId ?? null),
    });
  }

  /**
   * Upgrades a request to a WebSocket if its ticket is valid and unused. Returns a response for
   * refusals, or `undefined` when the upgrade happened.
   */
  async upgrade(
    request: Request,
    server: Server<Connection>,
  ): Promise<Response | undefined> {
    const who = await this.tickets.redeem(
      new URL(request.url).searchParams.get("ticket") ?? "",
    );
    if (!who)
      return new Response(
        "This connection link has expired. Ask for a new one.",
        { status: 401 },
      );
    const holder = Holder.decode(who.userId, who.sessionId);
    if (!holder)
      return new Response(
        "This connection link has expired. Ask for a new one.",
        { status: 401 },
      );
    const upgraded = server.upgrade(request, {
      data: {
        kind: "realtime",
        ...holder,
        deviceId: who.deviceId,
        topics: new Set<string>(),
        docSpaces: new Map<string, string>(),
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
        if (ws.data.userId) void this.join(ws, topic.user(ws.data.userId));
      },
      message: (ws: ServerWebSocket<Connection>, message: string | Buffer) => {
        void this.receive(ws, message);
      },
      close: (ws: ServerWebSocket<Connection>) => {
        this.connections.delete(ws);
        for (const name of ws.data.topics) void this.hub.release(name);
        ws.data.topics.clear();
        ws.data.docSpaces.clear();
      },
    };
  }

  /**
   * Asks every connection to reconnect elsewhere, spread over a few seconds, then closes them.
   * The hub stays open; `Services.close` closes it.
   */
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
      const actor = await this.actor(ws);
      if (!actor) return;
      switch (incoming.message.case) {
        // Follow spaces and notes, after checking access to each
        case "subscribe": {
          const { spaceIds, docIds } = incoming.message.value;
          if (
            ws.data.topics.size + spaceIds.length + docIds.length >
            MAX_TOPICS
          )
            throw HttpError.badRequest("Following too many notes at once.");
          // Check every item first, so a refused frame never leaves a partial subscription
          for (const spaceId of spaceIds)
            await this.sync.assertReadable(actor, checkId(spaceId));
          const docs = new Map<string, string>();
          for (const docId of docIds)
            docs.set(
              checkId(docId),
              (await this.sync.readableDocSpace(actor, checkId(docId))).spaceId,
            );
          for (const spaceId of spaceIds)
            await this.join(ws, topic.space(spaceId.toLowerCase()));
          for (const [docId, spaceId] of docs) {
            ws.data.docSpaces.set(topic.doc(docId), spaceId);
            await this.join(ws, topic.doc(docId));
          }
          return this.send(ws, { case: "ack", value: { ref } });
        }

        // Stop following
        case "unsubscribe": {
          const { spaceIds, docIds } = incoming.message.value;
          for (const name of [
            ...spaceIds.map((id) => topic.space(id)),
            ...docIds.map((id) => topic.doc(id)),
          ]) {
            this.leave(ws, name.toLowerCase());
            ws.data.docSpaces.delete(name.toLowerCase());
          }
          return this.send(ws, { case: "ack", value: { ref } });
        }

        // Append updates through the same checks as an HTTP push
        case "append": {
          const { docId, envelopes } = incoming.message.value;
          const header = envelopes[0] ? readEnvelopeHeader(envelopes[0]) : null;
          if (!header)
            throw HttpError.badRequest("An update couldn't be read.");
          const result = await this.sync.push(
            actor,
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
          // Only people with an identity others can check, where the server and plan allow it. A
          // guest's key only counts while the link still lets people edit
          if (
            actor.link &&
            !(actor.link.guest && actor.link.role >= ROLE.editor)
          )
            throw HttpError.forbidden(
              "Viewing through a link doesn't show you to others.",
            );
          const access = await this.sync.readableDocSpace(
            actor,
            checkId(docId),
          );
          if (header.spaceId !== access.spaceId)
            throw HttpError.badRequest("That presence message isn't valid.");
          if (!(await this.presenceAllowed(access)))
            throw new HttpError(
              403,
              "collaboration_unavailable",
              "Seeing each other in shared notes is turned off here. Edits still sync.",
            );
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

  /**
   * Who a socket acts as: its device while it's still signed in with the session that opened the
   * socket, or its link session while the link is still on. Either ending closes the socket. A
   * browser is held to the web editor's access as it is now, so turning it off or a plan that no
   * longer includes it refuses the frame, and a plan that opens only what's shared keeps it out of
   * the personal space.
   */
  private async actor(
    ws: ServerWebSocket<Connection>,
  ): Promise<SyncActor | null> {
    if (!ws.data.linkId) {
      const { userId, deviceId, sessionId } = ws.data;
      if (
        !userId ||
        !sessionId ||
        !(await this.devices.stillSignedIn(userId, deviceId, sessionId))
      ) {
        ws.close(ACCESS_ENDED, SIGNED_OUT);
        return null;
      }
      return {
        userId,
        deviceId,
        webScope: ws.data.browser
          ? await this.webEditor.require(userId)
          : undefined,
      };
    }
    const link = await this.links.active(ws.data.linkId);
    if (!link) {
      ws.close(ACCESS_ENDED, "This link was turned off");
      return null;
    }
    return {
      userId: null,
      deviceId: ws.data.deviceId,
      link: {
        id: link.id,
        spaceId: link.spaceId,
        role: link.role,
        guest: ws.data.guest,
      },
    };
  }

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

/** Who a socket belongs to, as its ticket carries it. */
type HolderFields = Pick<
  Connection,
  "userId" | "sessionId" | "browser" | "linkId" | "guest"
>;

/**
 * Packs who a ticket is for into the ticket's holder id, and unpacks it again: `link:<link>:<0|1>`
 * for a link session (the digit says whether it has a guest key), `web:<account>` for a browser
 * and `app:<account>` for any other device. A device's ticket also carries the session it asked
 * with, which its socket needs.
 */
const Holder = {
  /** The holder id for an actor. */
  encode(actor: SyncActor): string {
    if (actor.link) return `link:${actor.link.id}:${actor.link.guest ? 1 : 0}`;
    if (!actor.userId) throw new Error("A device's ticket needs its account");
    return `${actor.webScope ? "web" : "app"}:${actor.userId}`;
  },

  /** The socket fields a holder id and session stand for, or `null` when they can't be read. */
  decode(id: string, sessionId: string | null): HolderFields | null {
    const [kind, first, second, ...rest] = id.split(":");
    if (!first || rest.length > 0) return null;
    if (kind === "link" && second)
      return {
        userId: null,
        sessionId: null,
        browser: false,
        linkId: first,
        guest: second === "1",
      };
    if ((kind === "web" || kind === "app") && !second && sessionId)
      return {
        userId: first,
        sessionId,
        browser: kind === "web",
        linkId: null,
        guest: false,
      };
    return null;
  },
};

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
