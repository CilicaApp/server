import { and, eq, gt, isNull, lt } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import { keyRelay } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Limiter } from "../limits/limiter.ts";

/** How long a relay stays open. */
const RELAY_TTL_MS = 10 * 60 * 1000;

/** Relays one account can start per window, and the window. */
const RELAYS_PER_WINDOW = 20;
const RELAY_WINDOW_MS = 10 * 60 * 1000;

/**
 * Smallest and largest sealed value accepted: `nonce(24) || ciphertext || tag(16)` around a
 * 132-byte bundle is 172 bytes, and the ceiling leaves room for a later bundle version.
 */
const MIN_SEALED_BYTES = 24 + 16;
const MAX_SEALED_BYTES = 1024;

/** What went wrong when a relay is missing, written for people. */
const GONE =
  "This handoff has ended or expired. Start again from the Cilica app.";

// ---------- Key relays ---------- //

/**
 * Key relays (crypto.md §18): one sealed account bundle passed between the desktop app and a
 * browser on the same person's computer, when a new computer unlocks with a passkey or the app
 * adds one. The secret that opens it lives only in the browser's URL fragment, so the server
 * holds bytes it can't open, for ten minutes, and only for the account that started it.
 */
export class KeyRelays {
  constructor(
    private readonly db: Database,
    private readonly limiter: Limiter,
  ) {}

  /** Starts a relay, filled already or left for the other side to fill. */
  async create(
    userId: string,
    sealed: Uint8Array | null,
  ): Promise<{ id: string; expiresAt: Date }> {
    // A handful per account at a time is plenty for a person
    const rate = await this.limiter.hit(
      `keys:relay:${userId}`,
      RELAYS_PER_WINDOW,
      RELAY_WINDOW_MS,
    );
    if (!rate.allowed)
      throw HttpError.tooManyRequests(
        rate.retryAfterMs / 1000,
        "Too many handoffs between the app and your browser were started in a short time. Wait 10 minutes, then try again.",
      );
    if (sealed) assertSealed(sealed);

    const expiresAt = new Date(Date.now() + RELAY_TTL_MS);
    const [row] = await this.db.primary
      .insert(keyRelay)
      .values({ userId, sealed, expiresAt })
      .returning({ id: keyRelay.id });
    return { id: row!.id, expiresAt };
  }

  /** Fills an empty relay. 409 `relay_filled` when it already holds something. */
  async fill(
    userId: string,
    relayId: string,
    sealed: Uint8Array,
  ): Promise<void> {
    assertSealed(sealed);

    // Fill only an open, empty relay, in one step so two fills can't both land
    const [filled] = await this.db.primary
      .update(keyRelay)
      .set({ sealed })
      .where(and(this.open(userId, relayId), isNull(keyRelay.sealed)))
      .returning({ id: keyRelay.id });
    if (filled) return;

    // Say why: it's gone, or the other side already filled it
    await this.get(userId, relayId);
    throw HttpError.conflict(
      "This handoff already has keys in it. Start again from the Cilica app.",
      "relay_filled",
    );
  }

  /** What the relay holds so far, or 404 once it ended or expired. */
  async get(userId: string, relayId: string) {
    const [row] = await this.db.primary
      .select({ sealed: keyRelay.sealed, expiresAt: keyRelay.expiresAt })
      .from(keyRelay)
      .where(this.open(userId, relayId));
    if (!row) throw HttpError.notFound(GONE);
    return row;
  }

  /** Ends a relay. Ending one that's already gone is fine. */
  async end(userId: string, relayId: string): Promise<void> {
    await this.db.primary
      .delete(keyRelay)
      .where(and(eq(keyRelay.id, relayId), eq(keyRelay.userId, userId)));
  }

  /** Deletes relays that expired. Run by a scheduled job. */
  async sweep(): Promise<number> {
    const removed = await this.db.primary
      .delete(keyRelay)
      .where(lt(keyRelay.expiresAt, new Date()))
      .returning({ id: keyRelay.id });
    return removed.length;
  }

  /** Matches this account's relay while it's open. */
  private open(userId: string, relayId: string) {
    return and(
      eq(keyRelay.id, relayId),
      eq(keyRelay.userId, userId),
      gt(keyRelay.expiresAt, new Date()),
    );
  }
}

// ---------- Helpers ---------- //

/** A sealed bundle has a sane size. */
function assertSealed(sealed: Uint8Array): void {
  if (
    sealed.byteLength < MIN_SEALED_BYTES ||
    sealed.byteLength > MAX_SEALED_BYTES
  )
    throw HttpError.badRequest("The sealed keys have the wrong size.");
}
