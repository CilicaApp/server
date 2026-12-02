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

/** A host's reach, with one of its addresses to connect to (`null` when it doesn't resolve). */
export interface ResolvedHost {
  reach: HostReach;
  address: string | null;
}

/**
 * Resolves a URL's host and says whether any address it points at is private. Used before the
 * server calls an address someone typed (webhooks, AI and transcription providers), so a URL can't
 * be used to reach internal services. The address it returns is the one to connect to, so the
 * call goes where the check looked rather than wherever a second lookup points (`PinnedHost`).
 */
export async function resolveHost(url: URL): Promise<ResolvedHost> {
  // Literal addresses need no lookup
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await Bun.dns.lookup(host).catch(() => []);
  if (addresses.length === 0) return { reach: "unresolved", address: null };

  // Any private address makes the host private, including IPv4-mapped IPv6
  for (const { address, family } of addresses) {
    const mapped = address.startsWith("::ffff:") ? address.slice(7) : address;
    const kind =
      family === 6 && !address.startsWith("::ffff:") ? "ipv6" : "ipv4";
    if (PRIVATE.check(mapped, kind)) return { reach: "private", address };
  }
  return { reach: "public", address: addresses[0]!.address };
}

/** Where a URL's host points, without the address (see `resolveHost`). */
export async function reachOf(url: URL): Promise<HostReach> {
  return (await resolveHost(url)).reach;
}
