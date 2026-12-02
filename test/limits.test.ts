import { describe, expect, test } from "bun:test";
import { CircuitBreaker } from "../src/limits/circuit-breaker.ts";
import {
  type Limiter,
  LocalLimiter,
  ValkeyLimiter,
} from "../src/limits/limiter.ts";
import { UpstreamPolicy } from "../src/providers/upstream.ts";

/** The same conformance tests for every limiter; Valkey only when `TEST_VALKEY_URL` is set. */
const limiters: Array<[string, () => Limiter]> = [
  ["in memory", () => new LocalLimiter()],
];
if (process.env.TEST_VALKEY_URL)
  limiters.push([
    "Valkey",
    () => new ValkeyLimiter(process.env.TEST_VALKEY_URL!),
  ]);

for (const [name, make] of limiters) {
  describe(`limiter (${name})`, () => {
    test("counts requests in a window and says when to come back", async () => {
      const limiter = make();
      const key = `rate:${Bun.randomUUIDv7()}`;
      expect((await limiter.hit(key, 2, 60_000)).allowed).toBe(true);
      expect((await limiter.hit(key, 2, 60_000)).allowed).toBe(true);
      const refused = await limiter.hit(key, 2, 60_000);
      expect(refused.allowed).toBe(false);
      expect(refused.retryAfterMs).toBeGreaterThan(0);
      await limiter.close();
    });

    test("hands out at most `max` slots, and a released slot can be taken again", async () => {
      const limiter = make();
      const key = `slots:${Bun.randomUUIDv7()}`;
      const first = await limiter.acquire(key, 2);
      const second = await limiter.acquire(key, 2);
      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(await limiter.acquire(key, 2)).toBeNull();

      // Releasing twice frees one slot, not two
      await first!.release();
      await first!.release();
      const third = await limiter.acquire(key, 2);
      expect(third).not.toBeNull();
      expect(await limiter.acquire(key, 2)).toBeNull();
      await second!.release();
      await third!.release();
      await limiter.close();
    });
  });
}

describe("circuit breaker", () => {
  test("opens after repeated failures, then lets a request try after the cool-down", async () => {
    const breaker = new CircuitBreaker(3, 50);
    breaker.failed("p");
    breaker.failed("p");
    expect(breaker.openFor("p")).toBe(0);
    breaker.failed("p");
    expect(breaker.openFor("p")).toBeGreaterThan(0);

    // After the cool-down a request may try; one more failure opens it again
    await Bun.sleep(60);
    expect(breaker.openFor("p")).toBe(0);
    breaker.failed("p");
    expect(breaker.openFor("p")).toBeGreaterThan(0);

    // A success closes it
    breaker.succeeded("p");
    expect(breaker.openFor("p")).toBe(0);
  });
});

describe("provider addresses", () => {
  const strict = new UpstreamPolicy(false);
  const relaxed = new UpstreamPolicy(true);

  test("private hosts only when allowed, and plain schemes only on private hosts", async () => {
    await expect(
      strict.check("http://localhost:11434/v1", "http"),
    ).rejects.toThrow("private network");
    await expect(strict.check("https://127.0.0.1/v1", "http")).rejects.toThrow(
      "private network",
    );
    expect(
      (await relaxed.check("http://localhost:11434/v1", "http")).url.port,
    ).toBe("11434");
    await expect(
      relaxed.check("http://93.184.215.14/v1", "http"),
    ).rejects.toThrow("https");
    expect(
      (await strict.check("wss://93.184.215.14/stream", "ws")).url.protocol,
    ).toBe("wss:");
  });

  test("addresses can't carry credentials, a query, or the wrong scheme", async () => {
    await expect(
      relaxed.check("https://user:pass@example.com/v1", "http"),
    ).rejects.toThrow("password");
    await expect(
      relaxed.check("https://example.com/v1?x=1", "http"),
    ).rejects.toThrow("query");
    await expect(relaxed.check("https://example.com/v1", "ws")).rejects.toThrow(
      "wss://",
    );
  });
});
