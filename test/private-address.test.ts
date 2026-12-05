import { describe, expect, test } from "bun:test";
import { isPrivateAddress, resolveHost } from "../src/net/private-address.ts";

describe("private addresses", () => {
  test.each([
    // IPv4
    ["10.1.2.3", true],
    ["172.16.0.1", true],
    ["192.168.1.1", true],
    ["127.0.0.1", true],
    ["169.254.169.254", true],
    ["100.64.0.1", true],
    ["0.0.0.0", true],
    ["8.8.8.8", false],
    // IPv6 of its own
    ["::1", true],
    ["::", true],
    ["fc00::1", true],
    ["fd12:3456::1", true],
    ["fe80::1", true],
    ["fe80::1%eth0", true],
    ["2606:4700::1111", false],
    // IPv4-mapped, dotted and hex
    ["::ffff:127.0.0.1", true],
    ["::ffff:7f00:1", true],
    ["::ffff:a9fe:a9fe", true],
    ["0:0:0:0:0:ffff:10.0.0.1", true],
    ["::ffff:8.8.8.8", false],
    ["::ffff:808:808", false],
    // IPv4-compatible
    ["::127.0.0.1", true],
    ["::7f00:1", true],
    ["::8.8.8.8", false],
    // NAT64, well-known and local-use
    ["64:ff9b::127.0.0.1", true],
    ["64:ff9b::a00:1", true],
    ["64:ff9b::808:808", false],
    ["64:ff9b:1::808:808", true],
    // 6to4 carries its IPv4 address in the second and third groups
    ["2002:7f00:1::", true],
    ["2002:c0a8:101::1", true],
    ["2002:808:808::1", false],
    // Teredo hides where it leads
    ["2001::1", true],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", true],
    // Not an address at all fails closed
    ["not-an-address", true],
  ] as const)("%s is private: %p", (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });

  test.each([
    ["http://[::ffff:127.0.0.1]/", "private"],
    ["http://[::ffff:169.254.169.254]/latest/meta-data", "private"],
    ["http://[64:ff9b::10.0.0.1]/", "private"],
    ["http://[2002:a00:1::]/", "private"],
    ["http://[::ffff:8.8.8.8]/", "public"],
  ] as const)("a URL to %s is %s", async (url, reach) => {
    expect((await resolveHost(new URL(url))).reach).toBe(reach);
  });
});
