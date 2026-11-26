import { isIP } from "node:net";
import type { Context } from "hono";
import { getConnInfo } from "hono/bun";
import type { Config } from "../config.ts";

/**
 * The header the server puts the resolved client address in before handing a request to Better
 * Auth, which reads only this header. Any value a client sent is replaced.
 */
export const CLIENT_IP_HEADER = "x-cilica-client-ip";

/**
 * Works out a request's client address the same way everywhere: rate limits, API key address
 * allowlists, audit entries and Better Auth's sign-in limits.
 *
 * - With no trusted proxies, it's the socket's own address, so clients can't change it.
 * - Behind `CILICA_TRUSTED_PROXIES` proxies, each of which appends to `X-Forwarded-For`, it's the
 *   entry that many places from the end. Entries further left were written by the client and are
 *   ignored, so a client can't choose its own address by sending the header.
 * - With `CILICA_CLIENT_IP_HEADER`, it's that header, which the proxy must set itself, replacing
 *   any value the client sent (Cloudflare's `CF-Connecting-IP`, say).
 *
 * A header that's missing or doesn't hold an address falls back to the socket's address.
 */
export class ClientAddress {
  constructor(
    private readonly proxyHops: number,
    private readonly header: string | undefined,
  ) {}

  /** The policy the server's settings describe. */
  static fromConfig(config: Config): ClientAddress {
    return new ClientAddress(
      config.env.CILICA_TRUSTED_PROXIES,
      config.env.CILICA_CLIENT_IP_HEADER,
    );
  }

  /** The client address of a request Hono is handling. */
  of(c: Context): string | undefined {
    return this.resolve(c.req.raw.headers, socketAddress(c));
  }

  /** The client address from a request's headers and the address of the socket it came in on. */
  resolve(headers: Headers, socket: string | undefined): string | undefined {
    // A single-value header the proxy sets
    if (this.header) {
      const value = headers.get(this.header)?.split(",")[0]?.trim();
      if (value && isIP(value)) return value;
    }

    // The entry the outermost trusted proxy appended
    if (this.proxyHops > 0) {
      const chain = (headers.get("x-forwarded-for") ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const entry = chain[Math.max(0, chain.length - this.proxyHops)];
      if (entry && isIP(entry)) return entry;
    }

    // Otherwise whoever opened the connection
    return socket;
  }
}

/** The address of the socket a request came in on, when Bun is serving it. */
function socketAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // Not served by Bun (tests calling the app directly)
    return undefined;
  }
}
