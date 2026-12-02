import { RedisClient } from "bun";

/** The outcome of counting one request against a rate. */
export interface RateResult {
  allowed: boolean;
  /** When refused, how long until the window resets. */
  retryAfterMs: number;
}

/** A held concurrency slot. Release it exactly once when the work ends. */
export interface Lease {
  release(): Promise<void>;
}

/**
 * Per-account rate and concurrency limits (plan §15, Limits everywhere).
 *
 * On one node the counts live in memory. With several nodes they live in Valkey, so a person
 * can't get around a limit by landing on a different node. Both implementations pass the same
 * tests.
 */
export interface Limiter {
  /** Counts one request for `key` in a fixed window and says whether it's within `limit`. */
  hit(key: string, limit: number, windowMs: number): Promise<RateResult>;
  /**
   * Takes one of `max` slots for `key`, or returns `null` when all are taken. Slots held by a
   * node that dies free themselves after a couple of minutes; live leases keep themselves fresh.
   */
  acquire(key: string, max: number): Promise<Lease | null>;
  close(): Promise<void>;
}

// ---------- Single node ---------- //

/** How often the single-node limiter drops windows that have ended. */
const SWEEP_MS = 60_000;

/** In-memory limits for a single node. */
export class LocalLimiter implements Limiter {
  private readonly windows = new Map<
    string,
    { count: number; resetAt: number }
  >();
  private readonly slots = new Map<string, number>();

  /** When expired windows were last swept, so keys used once (tickets) don't pile up. */
  private sweptAt = Date.now();

  /** Fixed-window counter; expired windows are dropped as they're touched, and swept each minute. */
  async hit(key: string, limit: number, windowMs: number): Promise<RateResult> {
    // Drop every ended window now and then
    const now = Date.now();
    if (now - this.sweptAt >= SWEEP_MS) {
      this.sweptAt = now;
      for (const [name, entry] of this.windows)
        if (entry.resetAt <= now) this.windows.delete(name);
    }

    // Start a new window when the old one has ended
    let window = this.windows.get(key);
    if (!window || window.resetAt <= now) {
      window = { count: 0, resetAt: now + windowMs };
      this.windows.set(key, window);
    }

    // Count, and refuse beyond the limit
    window.count += 1;
    return window.count <= limit
      ? { allowed: true, retryAfterMs: 0 }
      : { allowed: false, retryAfterMs: window.resetAt - now };
  }

  /** Counts slots in use; nothing can leak, since the process holds every lease. */
  async acquire(key: string, max: number): Promise<Lease | null> {
    const held = this.slots.get(key) ?? 0;
    if (held >= max) return null;
    this.slots.set(key, held + 1);

    // Release once, removing the key when nothing is held
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        const left = (this.slots.get(key) ?? 1) - 1;
        if (left > 0) this.slots.set(key, left);
        else this.slots.delete(key);
      },
    };
  }

  async close(): Promise<void> {}
}

// ---------- Valkey ---------- //

/** Key prefix in Valkey, so limits never collide with anything else. */
const PREFIX = "cilica:limit:";

/** How long a lease lives without being renewed, so a dead node's slots come back. */
const LEASE_MS = 120_000;

/** Fixed-window counter: count, start the window's clock on the first hit, report time left. */
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('PTTL', KEYS[1])}`;

/** Slots as a sorted set of lease ids scored by expiry: drop expired ones, then take one if free. */
const ACQUIRE_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1`;

/** Limits shared by every node through Valkey. */
export class ValkeyLimiter implements Limiter {
  private readonly client: RedisClient;

  constructor(url: string) {
    this.client = new RedisClient(url);
  }

  async hit(key: string, limit: number, windowMs: number): Promise<RateResult> {
    const [count, ttl] = (await this.client.send("EVAL", [
      HIT_SCRIPT,
      "1",
      PREFIX + key,
      String(windowMs),
    ])) as [number, number];
    return count <= limit
      ? { allowed: true, retryAfterMs: 0 }
      : { allowed: false, retryAfterMs: Math.max(ttl, 0) };
  }

  async acquire(key: string, max: number): Promise<Lease | null> {
    // Take a slot atomically
    const name = PREFIX + key;
    const id = Bun.randomUUIDv7();
    const taken = await this.client.send("EVAL", [
      ACQUIRE_SCRIPT,
      "1",
      name,
      String(Date.now()),
      String(max),
      String(Date.now() + LEASE_MS),
      id,
      String(LEASE_MS),
    ]);
    if (taken !== 1) return null;

    // Keep the lease fresh while it's held, for long work such as a meeting's stream
    const renew = setInterval(() => {
      void this.client
        .send("ZADD", [name, "XX", String(Date.now() + LEASE_MS), id])
        .catch(() => undefined);
    }, LEASE_MS / 3);
    renew.unref();

    // Release once
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        clearInterval(renew);
        await this.client.send("ZREM", [name, id]).catch(() => undefined);
      },
    };
  }

  async close(): Promise<void> {
    this.client.close();
  }
}
