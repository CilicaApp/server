import { RedisClient, type Server } from "bun";
import type { Logger } from "../logger.ts";

/**
 * Fans realtime messages out to every node with subscribers on a topic (plan §15, Adapters).
 *
 * On one node, messages go straight to Bun's built-in topic pub/sub. With several nodes they go
 * through Valkey: each node subscribes to a topic's channel only while it has local subscribers,
 * and re-publishes what arrives to its own sockets. The update log in Postgres stays the source of
 * truth; a message lost here only means a device catches up on its next pull.
 */
export interface Hub {
  /** Attaches the node's WebSocket server, which delivers to local subscribers. */
  attach(server: Server<unknown>): void;
  /** Tells every node, this one included, to act on access that ended (see `Revocation`). */
  control(message: Revocation): Promise<void>;
  /** Adds something this node does with each control message (realtime, transcription). */
  onControl(handler: (message: Revocation) => void): void;
  /** Sends a binary message to every subscriber of `topic` on every node. */
  publish(topic: string, message: Uint8Array): Promise<void>;
  /** Notes that a local socket subscribed to `topic`. */
  retain(topic: string): Promise<void>;
  /** Notes that a local socket left `topic`. */
  release(topic: string): Promise<void>;
  close(): Promise<void>;
}

// ---------- Single node ---------- //

/**
 * Access that ended, for every node to apply to its own sockets: a member left a space (or the
 * space went), a link was turned off, a device was removed, or a session ended.
 */
export type Revocation =
  | { spaceId: string; userId?: string }
  | { linkId: string }
  | { deviceId: string }
  | { sessionId: string };

/** Close code for a socket whose access ended. */
export const ACCESS_ENDED = 4403;

/** Close reason for a device's socket whose session ended or no longer counts. */
export const SIGNED_OUT = "This device was signed out";

/** In-process fan-out for a single node. */
export class LocalHub implements Hub {
  private server: Server<unknown> | undefined;
  private readonly handlers: Array<(message: Revocation) => void> = [];

  attach(server: Server<unknown>): void {
    this.server = server;
  }

  async control(message: Revocation): Promise<void> {
    for (const handler of this.handlers) handler(message);
  }

  onControl(handler: (message: Revocation) => void): void {
    this.handlers.push(handler);
  }

  async publish(topic: string, message: Uint8Array): Promise<void> {
    this.server?.publish(topic, message);
  }

  async retain(): Promise<void> {}

  async release(): Promise<void> {}

  async close(): Promise<void> {}
}

// ---------- Valkey ---------- //

/** Channel prefix in Valkey, so the server's channels never collide with anything else. */
const PREFIX = "cilica:rt:";

/** The channel control messages travel on. */
const CONTROL = "cilica:rt-control";

/** Cross-node fan-out through Valkey pub/sub. */
export class ValkeyHub implements Hub {
  private server: Server<unknown> | undefined;
  private readonly publisher: RedisClient;
  private readonly subscriber: RedisClient;
  private readonly counts = new Map<string, number>();
  private readonly handlers: Array<(message: Revocation) => void> = [];

  constructor(
    url: string,
    private readonly logger: Logger,
  ) {
    // Subscribing takes over a connection, so publishing needs its own
    this.publisher = new RedisClient(url);
    this.subscriber = new RedisClient(url);
  }

  attach(server: Server<unknown>): void {
    this.server = server;
  }

  async control(message: Revocation): Promise<void> {
    await this.publisher
      .publish(CONTROL, JSON.stringify(message))
      .catch((error) => {
        this.logger.warn("realtime control failed", { error });
      });
  }

  onControl(handler: (message: Revocation) => void): void {
    // One subscription hands each message to every handler
    this.handlers.push(handler);
    if (this.handlers.length > 1) return;
    void this.subscriber
      .subscribe(CONTROL, (message) => {
        let parsed: Revocation;
        try {
          parsed = JSON.parse(message) as Revocation;
        } catch {
          // A message this node can't read changes nothing
          return;
        }
        for (const each of this.handlers) each(parsed);
      })
      .catch((error) => {
        this.logger.warn("realtime control subscription failed", { error });
      });
  }

  async publish(topic: string, message: Uint8Array): Promise<void> {
    // Valkey channels carry strings; base64 keeps binary frames intact
    await this.publisher
      .publish(PREFIX + topic, Buffer.from(message).toString("base64"))
      .catch((error) => {
        this.logger.warn("realtime publish failed", { topic, error });
      });
  }

  async retain(topic: string): Promise<void> {
    // Subscribe to the channel when the first local socket joins
    const count = (this.counts.get(topic) ?? 0) + 1;
    this.counts.set(topic, count);
    if (count > 1) return;
    await this.subscriber.subscribe(PREFIX + topic, (message) => {
      this.server?.publish(topic, Buffer.from(message, "base64"));
    });
  }

  async release(topic: string): Promise<void> {
    // Unsubscribe when the last local socket leaves
    const count = (this.counts.get(topic) ?? 0) - 1;
    if (count > 0) {
      this.counts.set(topic, count);
      return;
    }
    this.counts.delete(topic);
    await this.subscriber.unsubscribe(PREFIX + topic).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.publisher.close();
    this.subscriber.close();
  }
}
