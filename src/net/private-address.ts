import { BlockList, isIP } from "node:net";

/** Private, loopback, link-local, carrier-grade NAT and cloud metadata ranges. */
const PRIVATE = (() => {
  const list = new BlockList();
  for (const [address, bits] of [
    ["10.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["100.64.0.0", 10],
    ["0.0.0.0", 8],
  ] as const)
    list.addSubnet(address, bits, "ipv4");
  for (const [address, bits] of [
    ["::1", 128],
    ["fc00::", 7],
    ["fe80::", 10],
    ["::", 128],
  ] as const)
    list.addSubnet(address, bits, "ipv6");
  return list;
})();

/** Where a host name points: every address is public, at least one is private, or it doesn't resolve. */
export type HostReach = "public" | "private" | "unresolved";

/**
 * Resolves a URL's host and says whether any address it points at is private. Used before the
 * server calls an address someone typed (webhooks, AI and transcription providers), so a URL can't
 * be used to reach internal services.
 */
export async function reachOf(url: URL): Promise<HostReach> {
  // Literal addresses need no lookup
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await Bun.dns.lookup(host).catch(() => []);
  if (addresses.length === 0) return "unresolved";

  // Any private address makes the host private, including IPv4-mapped IPv6
  for (const { address, family } of addresses) {
    const mapped = address.startsWith("::ffff:") ? address.slice(7) : address;
    const kind =
      family === 6 && !address.startsWith("::ffff:") ? "ipv6" : "ipv4";
    if (PRIVATE.check(mapped, kind)) return "private";
  }
  return "public";
}
