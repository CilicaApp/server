import { deriveKey, hmacHex, safeEqual } from "./secret-box.ts";

/** How long a ticket stays valid. */
const TICKET_MS = 60_000;

/** Who a ticket was issued to. */
export interface TicketHolder {
  userId: string;
  deviceId: string;
}

/**
 * Short-lived, HMAC-signed tickets that let a registered device open a WebSocket. Browsers can't
 * set headers on WebSockets, so a device asks for a ticket over authenticated HTTP and puts it in
 * the socket's address. Each purpose derives its own key, so a ticket for one kind of socket
 * never opens another.
 */
export class Tickets {
  private constructor(private readonly key: Uint8Array<ArrayBuffer>) {}

  /** Builds a signer whose key is derived from the master key for `purpose`. */
  static async create(
    masterKey: Uint8Array<ArrayBuffer>,
    purpose: string,
  ): Promise<Tickets> {
    return new Tickets(await deriveKey(masterKey, purpose));
  }

  /** A ticket for this device, valid for the next minute. */
  issue(holder: TicketHolder): string {
    const body = `${holder.userId}.${holder.deviceId}.${Date.now() + TICKET_MS}`;
    return `${Buffer.from(body).toString("base64url")}.${hmacHex(this.key, body)}`;
  }

  /** Reads a ticket, or returns `null` if it's forged or expired. */
  read(ticket: string): TicketHolder | null {
    // Check the signature before trusting anything in the body
    const [encoded, mac] = ticket.split(".");
    if (!encoded || !mac) return null;
    const body = Buffer.from(encoded, "base64url").toString();
    if (!safeEqual(mac, hmacHex(this.key, body))) return null;

    // Then the expiry
    const [userId, deviceId, expires] = body.split(".");
    if (!userId || !deviceId || Number(expires) < Date.now()) return null;
    return { userId, deviceId };
  }
}
