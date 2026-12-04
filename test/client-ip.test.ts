import { describe, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { AuthRateLimitStore } from "../src/auth/rate-limit-store.ts";
import { Config, ConfigError } from "../src/config.ts";
import { ClientAddress } from "../src/http/client-ip.ts";
import {
  type Limiter,
  LocalLimiter,
  ValkeyLimiter,
} from "../src/limits/limiter.ts";
import { createTestServer, uniqueEmail } from "./harness.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";

// ---------- Client address ---------- //

/** Headers with the given `X-Forwarded-For` and anything else. */
function headers(forwarded?: string, extra: Record<string, string> = {}) {
  const result = new Headers(extra);
  if (forwarded !== undefined) result.set("x-forwarded-for", forwarded);
  return result;
}

const SOCKET = "10.0.0.5";

describe("client address", () => {
  test("without trusted proxies, it's the socket and headers are ignored", () => {
    const addresses = new ClientAddress(0, undefined);
    expect(addresses.resolve(headers("203.0.113.9"), SOCKET)).toBe(SOCKET);
  });

  test("behind one proxy, it's the last entry, so a client can't choose its own", () => {
    const addresses = new ClientAddress(1, undefined);
    // The proxy appended the real address after whatever the client sent
    expect(addresses.resolve(headers("6.6.6.6, 203.0.113.9"), SOCKET)).toBe(
      "203.0.113.9",
    );
    expect(addresses.resolve(headers("203.0.113.9"), SOCKET)).toBe(
      "203.0.113.9",
    );
  });

  test("behind two proxies, it's the second entry from the end", () => {
    const addresses = new ClientAddress(2, undefined);
    expect(
      addresses.resolve(headers("6.6.6.6, 203.0.113.9, 10.0.0.2"), SOCKET),
    ).toBe("203.0.113.9");
  });

  test("a missing or malformed header falls back to the socket", () => {
    const addresses = new ClientAddress(1, undefined);
    expect(addresses.resolve(headers(), SOCKET)).toBe(SOCKET);
    expect(addresses.resolve(headers("not-an-address"), SOCKET)).toBe(SOCKET);
  });

  test("a header the proxy sets wins over X-Forwarded-For", () => {
    const addresses = new ClientAddress(1, "cf-connecting-ip");
    expect(
      addresses.resolve(
        headers("6.6.6.6, 10.0.0.2", { "cf-connecting-ip": "2001:db8::1" }),
        SOCKET,
      ),
    ).toBe("2001:db8::1");
    // Without it, the usual rules apply
    expect(addresses.resolve(headers("6.6.6.6, 10.0.0.2"), SOCKET)).toBe(
      "10.0.0.2",
    );
  });
});

// ---------- Settings ---------- //

/** Loads a config with only the proxy settings varying. */
function load(env: Record<string, string>) {
  return Config.load({
    NODE_ENV: "test",
    CILICA_PUBLIC_URL: "http://localhost:8080",
    CILICA_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    DATABASE_URL: "postgres://localhost/cilica_test",
    ...env,
  });
}

describe("trusted proxy settings", () => {
  test("take true, false or a count, and default to none", () => {
    expect(load({}).env.CILICA_TRUSTED_PROXIES).toBe(0);
    expect(
      load({ CILICA_TRUSTED_PROXIES: "true" }).env.CILICA_TRUSTED_PROXIES,
    ).toBe(1);
    expect(
      load({ CILICA_TRUSTED_PROXIES: "false" }).env.CILICA_TRUSTED_PROXIES,
    ).toBe(0);
    expect(
      load({ CILICA_TRUSTED_PROXIES: "2" }).env.CILICA_TRUSTED_PROXIES,
    ).toBe(2);
  });

  test("refuse anything else with a readable message", () => {
    expect(() => load({ CILICA_TRUSTED_PROXIES: "maybe" })).toThrow(
      ConfigError,
    );
    expect(() => load({ CILICA_CLIENT_IP_HEADER: "not a header" })).toThrow(
      ConfigError,
    );
  });
});

// ---------- Better Auth ---------- //

describe("Better Auth's view of the address", () => {
  test("is the resolved address, never the client's own headers", async () => {
    const { services, request } = await createTestServer({
      CILICA_TRUSTED_PROXIES: "1",
    });
    const email = uniqueEmail();
    const password = "correct horse battery";
    const { id } = await services.accounts.provision(
      {
        email,
        name: "Proxy test",
        password: (await registerPassword(request, password)).value,
      },
      SYSTEM,
    );

    // The client fakes both the start of the chain and the server's own header
    const response = await signInWithPassword(request, email, password, {
      headers: {
        "x-forwarded-for": "6.6.6.6, 203.0.113.9",
        "x-cilica-client-ip": "1.1.1.1",
      },
    });
    expect(response.status).toBe(200);

    // The session records the address the proxy appended
    const rows = await services.db
      .sql`SELECT ip_address FROM session WHERE user_id = ${id}`;
    expect(rows.map((row: { ip_address: string }) => row.ip_address)).toEqual([
      "203.0.113.9",
    ]);
  });
});

// ---------- Shared sign-in limits ---------- //

/** Two "nodes" sharing one count: one in-memory limiter, or two Valkey clients. */
const pairs: Array<[string, () => [Limiter, Limiter]]> = [
  [
    "one node",
    () => {
      const limiter = new LocalLimiter();
      return [limiter, limiter];
    },
  ],
];
if (process.env.TEST_VALKEY_URL)
  pairs.push([
    "two nodes on Valkey",
    () => [
      new ValkeyLimiter(process.env.TEST_VALKEY_URL!),
      new ValkeyLimiter(process.env.TEST_VALKEY_URL!),
    ],
  ]);

for (const [name, make] of pairs) {
  describe(`sign-in limit store (${name})`, () => {
    test("counts every node's requests against one limit", async () => {
      const [first, second] = make();
      const nodes = [
        new AuthRateLimitStore(first),
        new AuthRateLimitStore(second),
      ];
      const key = `203.0.113.9|/sign-in/email|${Bun.randomUUIDv7()}`;
      const rule = { window: 60, max: 10 };

      // Ten attempts split across the nodes all pass
      for (let attempt = 0; attempt < 10; attempt++) {
        const result = await nodes[attempt % 2]!.consume(key, rule);
        expect(result).toEqual({ allowed: true, retryAfter: null });
      }

      // The eleventh is refused on either node, with a wait in whole seconds
      for (const node of nodes) {
        const refused = await node.consume(key, rule);
        expect(refused.allowed).toBe(false);
        expect(refused.retryAfter).toBeGreaterThanOrEqual(1);
        expect(refused.retryAfter).toBeLessThanOrEqual(60);
      }

      await first.close();
      await second.close();
    });
  });
}
