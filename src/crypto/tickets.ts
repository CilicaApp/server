import type { Limiter } from "../limits/limiter.ts";
import { deriveKey, hmacHex, safeEqual } from "./secret-box.ts";

/** How long a ticket stays valid. */
const TICKET_MS = 60_000;

/** Who a ticket was issued to, and the session it asked with (none for a link session). */
export interface TicketHolder {
  userId: string;
  deviceId: string;
  sessionId: string | null;
}

/**
 * Short-lived, HMAC-signed tickets that let a registered device open a WebSocket. Browsers can't
 * set headers on WebSockets, so a device asks for a ticket over authenticated HTTP and puts it in
 * the socket's address. Each purpose derives its own key, so a ticket for one kind of socket
 * never opens another.
 */
export class Tickets {
  private constructor(
    private readonly key: Uint8Array<ArrayBuffer>,
    private readonly purpose: string,
    private readonly limiter: Limiter,
  ) {}

  /**
   * Builds a signer whose key is derived from the master key for `purpose`. `limiter` remembers
   * which tickets were used, across nodes when clustered.
   */
  static async create(
    masterKey: Uint8Array<ArrayBuffer>,
    purpose: string,
    limiter: Limiter,
  ): Promise<Tickets> {
    return new Tickets(await deriveKey(masterKey, purpose), purpose, limiter);
  }

  /**
   * A ticket for this device, valid for the next minute. A random nonce makes every ticket
   * different, so two asked for in the same millisecond don't use each other up.
   */
  issue(holder: TicketHolder): string {
    const session = holder.sessionId ?? NO_SESSION;
    const nonce = Buffer.from(
      crypto.getRandomValues(new Uint8Array(12)),
    ).toString("base64url");
    const body = `${holder.userId}.${holder.deviceId}.${session}.${Date.now() + TICKET_MS}.${nonce}`;
    return `${Buffer.from(body).toString("base64url")}.${hmacHex(this.key, body)}`;
  }

  /**
   * Reads a ticket and uses it up: the first redemption gets its holder, any later one `null`,
   * as does a forged or expired ticket. A ticket that leaked (into a log or a proxy) can't open a
   * second connection.
   */
  async redeem(ticket: string): Promise<TicketHolder | null> {
    const holder = this.read(ticket);
    if (!holder) return null;
    const mac = ticket.split(".")[1]!;
    const use = await this.limiter.hit(
      `ticket:${this.purpose}:${mac}`,
      1,
      TICKET_MS,
    );
    return use.allowed ? holder : null;
  }

  /** Reads a ticket without using it up, or returns `null` if it's forged or expired. */
  read(ticket: string): TicketHolder | null {
    // Exactly a body and its signature, so one ticket has one spelling (and one use)
    const parts = ticket.split(".");
    if (parts.length !== 2) return null;
    const [encoded, mac] = parts as [string, string];
    if (!encoded || !mac) return null;

    // Check the signature before trusting anything in the body
    const body = Buffer.from(encoded, "base64url").toString();
    if (!safeEqual(mac, hmacHex(this.key, body))) return null;

    // Then the expiry
    const [userId, deviceId, session, expires, nonce] = body.split(".");
    if (
      !userId ||
      !deviceId ||
      !session ||
      !nonce ||
      Number(expires) < Date.now()
    )
      return null;
    return {
      userId,
      deviceId,
      sessionId: session === NO_SESSION ? null : session,
    };
  }
}

/** Stands for no session in a ticket's body. */
const NO_SESSION = "-";
