import type { BetterAuthRateLimitStorage } from "@better-auth/core";
import type { Limiter } from "../limits/limiter.ts";

/** Keeps Better Auth's counts apart from the server's own limits in the shared limiter. */
const PREFIX = "auth:";

/**
 * Better Auth's sign-in rate limits, counted in the server's shared limiter.
 *
 * Only used when the server is clustered (`VALKEY_URL`), so every node counts against the same
 * total and "10 sign-ins a minute" stays 10 however many nodes there are. A single node keeps
 * Better Auth's own in-memory store instead. Counting and checking is one atomic step, which is
 * what Better Auth requires of a custom store.
 */
export class AuthRateLimitStore implements BetterAuthRateLimitStorage {
  constructor(private readonly limiter: Limiter) {}

  /** Counts one request for `key` against `rule` (its window in seconds). */
  consume = async (
    key: string,
    rule: { window: number; max: number },
  ): Promise<{ allowed: boolean; retryAfter: number | null }> => {
    const result = await this.limiter.hit(
      PREFIX + key,
      rule.max,
      rule.window * 1000,
    );
    return result.allowed
      ? { allowed: true, retryAfter: null }
      : {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
        };
  };
}
