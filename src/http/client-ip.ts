import type { Context } from "hono";
import { getConnInfo } from "hono/bun";

/**
 * The client's IP address. Behind a trusted reverse proxy (`CILICA_TRUSTED_PROXIES=true`) it's the
 * first address in `X-Forwarded-For`; otherwise the socket's own address, so clients can't spoof it.
 */
export function clientIp(
  c: Context,
  trustProxies: boolean,
): string | undefined {
  if (trustProxies) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // Not served by Bun (tests calling the app directly)
    return undefined;
  }
}
