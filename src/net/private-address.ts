import { BlockList, isIP } from "node:net";

// ---------- Ranges ---------- //

/** Private, loopback, link-local, carrier-grade NAT and cloud metadata IPv4 ranges. */
const PRIVATE_V4 = (() => {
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
  return list;
})();

/**
 * Unique-local and link-local IPv6 ranges. Loopback and the unspecified address sit in `::/96`,
 * which `embeddedIpv4` reads as IPv4 (`0.0.0.1`, `0.0.0.0`), inside `0.0.0.0/8`.
 */
const PRIVATE_V6 = (() => {
  const list = new BlockList();
  for (const [address, bits] of [
    ["fc00::", 7],
    ["fe80::", 10],
  ] as const)
    list.addSubnet(address, bits, "ipv6");
  return list;
})();

// ---------- Classifying an address ---------- //

/**
 * Whether an IP address is private. An IPv6 address that carries an IPv4 one (mapped,
 * compatible, NAT64, 6to4) is judged by that IPv4 address; local-use NAT64 and Teredo, whose
 * targets can't be told from the address, count as private, as does anything that doesn't parse.
 */
export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) return PRIVATE_V4.check(address, "ipv4");
  const plain = address.split("%")[0]!;
  const bytes = ipv6Bytes(plain);
  if (!bytes) return true;
  const embedded = embeddedIpv4(bytes);
  if (embedded === "opaque") return true;
  if (embedded) return PRIVATE_V4.check(embedded, "ipv4");
  return PRIVATE_V6.check(plain, "ipv6");
}

/**
 * The IPv4 address an IPv6 one carries, `"opaque"` when it reaches IPv4 in a way the address
 * doesn't show, or `undefined` for a plain IPv6 address.
 */
function embeddedIpv4(bytes: Uint8Array): string | "opaque" | undefined {
  const zeros = (from: number, to: number) =>
    bytes.subarray(from, to).every((byte) => byte === 0);
  const ipv4 = (at: number) => bytes.subarray(at, at + 4).join(".");
  const prefix = (...start: number[]) =>
    start.every((byte, index) => bytes[index] === byte);

  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible, which takes in :: and ::1)
  if (zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return ipv4(12);
  if (zeros(0, 12)) return ipv4(12);

  // 64:ff9b::a.b.c.d (NAT64, well-known); 64:ff9b:1::/48 is local-use, mapped however its network likes
  if (prefix(0x00, 0x64, 0xff, 0x9b) && zeros(4, 12)) return ipv4(12);
  if (prefix(0x00, 0x64, 0xff, 0x9b, 0x00, 0x01)) return "opaque";

  // 2002:aabb:ccdd::/48 (6to4) carries a.b.c.d; 2001::/32 (Teredo) hides its server's network
  if (prefix(0x20, 0x02)) return ipv4(2);
  if (prefix(0x20, 0x01, 0x00, 0x00)) return "opaque";
  return undefined;
}

/** The 16 bytes of an IPv6 address in any textual form, or `null` if it isn't one. */
function ipv6Bytes(address: string): Uint8Array | null {
  // A dotted IPv4 tail stands for the last two groups
  let text = address.toLowerCase();
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    if (isIP(dotted[2]!) !== 4) return null;
    const [a, b, c, d] = dotted[2]!.split(".").map(Number) as [
      number,
      number,
      number,
      number,
    ];
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  // "::" stands for as many zero groups as are missing, at least one
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];

  // Each group is up to four hex digits
  const bytes = new Uint8Array(16);
  for (const [index, group] of groups.entries()) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

// ---------- Resolving a host ---------- //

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

  // Any private address makes the host private
  for (const { address } of addresses)
    if (isPrivateAddress(address)) return { reach: "private", address };
  return { reach: "public", address: addresses[0]!.address };
}

/** Where a URL's host points, without the address (see `resolveHost`). */
export async function reachOf(url: URL): Promise<HostReach> {
  return (await resolveHost(url)).reach;
}
