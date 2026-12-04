import * as opaque from "@serenity-kit/opaque";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { and, eq, gt, lt } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { deriveKey, type SecretBox } from "../crypto/secret-box.ts";
import type { Database } from "../db/database.ts";
import {
  account,
  passwordTicket,
  serverSetting,
  user,
} from "../db/schema/index.ts";
import type { Limiter } from "../limits/limiter.ts";
import type { Settings } from "../settings/settings.ts";

// ---------- Formats ---------- //

/** Prefix of a stored OPAQUE credential: `opaque$v1$<identifier>$<registration record>`. */
const STORED_PREFIX = "opaque$v1$";

/** Prefix of a proof that a password sign-in just succeeded, as clients pass it to Better Auth. */
const PROOF_PREFIX = "opaque-proof$";

/** Where the server's OPAQUE keys live in `server_setting`, sealed. */
const SETUP_KEY = "opaque.serverSetup";

/** How long a registration id from `/opaque/register` can be used to store a password. */
const REGISTRATION_MS = 15 * 60_000;

/** How long a started login waits for its finish message. */
const LOGIN_MS = 5 * 60_000;

/** How long a proof can be swapped for a session. */
const PROOF_MS = 2 * 60_000;

/** The window `auth.passwordAttempts` counts sign-in attempts in, per account. */
export const ATTEMPT_WINDOW_MS = 15 * 60_000;

/** A registration record for Ristretto255 with SHA-512: client key, envelope, masking key. */
const RECORD_BYTES = 192;

/** Unpadded base64url, as every OPAQUE message is on the wire. */
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** What a started login keeps until it finishes. */
interface PendingLogin {
  /** `null` for an email without a password, so the answer looks the same either way. */
  identifier: string | null;
  state: string;
}

// ---------- OpaquePasswords ---------- //

/**
 * Passwords the server never sees (OPAQUE, RFC 9807, through `@serenity-kit/opaque`).
 *
 * Better Auth keeps doing sign-up, reset, sign-in, two-factor and sessions. This class swaps what
 * goes where Better Auth expects a password:
 *
 * - **Storing a password.** The client runs OPAQUE registration with `/opaque/register` and sends
 *   `opaque$v1$<registrationId>$<record>` as the password. `hash` checks the registration id was
 *   issued here recently and stores `opaque$v1$<identifier>$<record>`. The record can't be turned
 *   back into the password.
 * - **Proving a password.** The client runs OPAQUE login with `/opaque/login` and
 *   `/opaque/login/finish`, which answers with a one-use proof. The client sends that proof as the
 *   password, and `verify` accepts it only for the credential it was made for.
 *
 * The client also gets OPAQUE's export key, which only someone who knows the password can work
 * out. It derives the key that opens the account's keys from it (crypto.md §20). The server never
 * learns it.
 */
export class OpaquePasswords {
  /** The server's OPAQUE keys, loaded or made on first use. */
  private setup: Promise<string> | undefined;

  private constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly limiter: Limiter,
    private readonly settings: Settings,
    /** HMAC key that signs registration ids, so `hash` can trust one without storing it. */
    private readonly registrationKey: CryptoKey,
  ) {}

  /** Builds the service, deriving its registration key from the master key. */
  static async create(deps: {
    db: Database;
    box: SecretBox;
    limiter: Limiter;
    settings: Settings;
    masterKey: Uint8Array<ArrayBuffer>;
  }): Promise<OpaquePasswords> {
    // OPAQUE is WebAssembly; it must load before the first call
    await opaque.ready;
    const raw = await deriveKey(deps.masterKey, "opaque-registration");
    const key = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return new OpaquePasswords(
      deps.db,
      deps.box,
      deps.limiter,
      deps.settings,
      key,
    );
  }

  // ---------- Registration ---------- //

  /**
   * Answers the first OPAQUE registration message. The registration id names a fresh identifier
   * and is signed, so it can be checked later without storing anything.
   */
  async register(registrationRequest: string) {
    const identifier = Bun.randomUUIDv7();
    const { registrationResponse } = opaque.server.createRegistrationResponse({
      serverSetup: await this.serverSetup(),
      userIdentifier: identifier,
      registrationRequest,
    });
    const issuedAt = Date.now();
    const registrationId = `${identifier}.${issuedAt}.${await this.mac(`${identifier}.${issuedAt}`)}`;
    return { registrationId, registrationResponse };
  }

  /**
   * Turns what a client sends as a new password into what is stored, or `null` when it isn't a
   * recent OPAQUE registration from this server. Deterministic, so the same input always gives
   * the same stored value.
   */
  async stored(clientValue: string): Promise<string | null> {
    // `opaque$v1$<identifier>.<issuedAt>.<mac>$<record>`
    if (!clientValue.startsWith(STORED_PREFIX)) return null;
    const [registrationId, record, extra] = clientValue
      .slice(STORED_PREFIX.length)
      .split("$");
    if (!registrationId || !record || extra !== undefined) return null;
    const [identifier, issuedAt, mac] = registrationId.split(".");
    if (!identifier || !issuedAt || !mac) return null;

    // The id must be ours and recent
    const age = Date.now() - Number(issuedAt);
    if (!Number.isFinite(age) || age < 0 || age > REGISTRATION_MS) return null;
    const expected = await this.mac(`${identifier}.${issuedAt}`);
    if (!safeEqualText(mac, expected)) return null;

    // The record must be the right size for this cipher suite
    if (!BASE64URL.test(record)) return null;
    if (Buffer.from(record, "base64url").byteLength !== RECORD_BYTES)
      return null;
    return `${STORED_PREFIX}${identifier}$${record}`;
  }

  // ---------- Login ---------- //

  /**
   * Answers the first OPAQUE login message. An email without a password gets a made-up answer of
   * the same shape, so the answer never says whether an account exists. Every start counts against
   * the account's attempts, because the answer is enough to test one password offline.
   */
  async startLogin(email: string, startLoginRequest: string) {
    // Count the attempt first, whether or not the account exists
    const normalized = email.trim().toLowerCase();
    await this.countAttempt(normalized);

    // The stored credential, if this email has one
    const [row] = await this.db.primary
      .select({ password: account.password })
      .from(user)
      .innerJoin(
        account,
        and(eq(account.userId, user.id), eq(account.providerId, "credential")),
      )
      .where(eq(user.email, normalized));
    const credential = parseStored(row?.password);

    // Answer, keeping the server's half sealed until the client finishes
    const { serverLoginState, loginResponse } = opaque.server.startLogin({
      serverSetup: await this.serverSetup(),
      userIdentifier: credential?.identifier ?? `unknown:${normalized}`,
      registrationRecord: credential?.record ?? null,
      startLoginRequest,
    });
    const loginId = randomToken();
    await this.putTicket(
      loginId,
      "login",
      {
        identifier: credential?.identifier ?? null,
        state: serverLoginState,
      } satisfies PendingLogin,
      LOGIN_MS,
    );
    return { loginId, loginResponse };
  }

  /**
   * Checks the client's last OPAQUE login message. On success returns a one-use proof that signs
   * in only the account this login was for; otherwise `null`.
   */
  async finishLogin(
    loginId: string,
    finishLoginRequest: string,
  ): Promise<string | null> {
    // The login is taken whatever happens next, so a finish message can't be tried twice
    const pending = await this.takeTicket<PendingLogin>(loginId, "login");
    if (!pending?.identifier) return null;

    // OPAQUE throws when the client didn't know the password
    try {
      opaque.server.finishLogin({
        serverLoginState: pending.state,
        finishLoginRequest,
      });
    } catch {
      return null;
    }

    // A proof for exactly this credential
    const proof = randomToken();
    await this.putTicket(
      sha256Hex(proof),
      "proof",
      { identifier: pending.identifier },
      PROOF_MS,
    );
    return `${PROOF_PREFIX}${proof}`;
  }

  /**
   * Whether `password` is a live proof for the stored credential `hash`. Takes the proof, so it
   * works once. Better Auth calls this wherever it checks a password.
   */
  async verify(hash: string, password: string): Promise<boolean> {
    const credential = parseStored(hash);
    if (!credential || !password.startsWith(PROOF_PREFIX)) return false;
    const proof = password.slice(PROOF_PREFIX.length);
    const taken = await this.takeTicket<{ identifier: string }>(
      sha256Hex(proof),
      "proof",
    );
    return (
      taken !== null && safeEqualText(taken.identifier, credential.identifier)
    );
  }

  /**
   * What Better Auth stores for a new password: the client's OPAQUE registration, checked. A
   * proof only ever reaches here when an account has no password, for Better Auth's timing
   * equaliser; anything else is a password sent in the clear, which this server refuses.
   */
  async hash(password: string): Promise<string> {
    const stored = await this.stored(password);
    if (stored) return stored;
    if (password.startsWith(PROOF_PREFIX)) return "!";
    throw new APIError("BAD_REQUEST", {
      code: "PASSWORD_NOT_PROTECTED",
      message:
        "This page can't set passwords on this server. Reload it, or update the Cilica app, and try again.",
    });
  }

  // ---------- Housekeeping ---------- //

  /** Deletes logins and proofs that expired without being used. Returns how many. */
  async sweep(): Promise<number> {
    const removed = await this.db.primary
      .delete(passwordTicket)
      .where(lt(passwordTicket.expiresAt, new Date()))
      .returning({ id: passwordTicket.id });
    return removed.length;
  }

  // ---------- Internals ---------- //

  /**
   * The server's OPAQUE keys: its OPRF seed and key-exchange key pair. Made once and kept sealed
   * in `server_setting`, where `Reseal` moves it to a new master key. Changing it would make every
   * stored password unusable, so it is never replaced.
   */
  private serverSetup(): Promise<string> {
    this.setup ??= this.loadSetup().catch((error) => {
      this.setup = undefined;
      throw error;
    });
    return this.setup;
  }

  /** Loads the sealed setup, making it first if no node has yet. */
  private async loadSetup(): Promise<string> {
    const context = `setting:${SETUP_KEY}`;

    // Whichever node writes first wins; everyone reads the stored one
    await this.db.primary
      .insert(serverSetting)
      .values({
        key: SETUP_KEY,
        sealed: await this.box.seal(opaque.server.createSetup(), context),
      })
      .onConflictDoNothing();
    const [row] = await this.db.primary
      .select({ sealed: serverSetting.sealed })
      .from(serverSetting)
      .where(eq(serverSetting.key, SETUP_KEY));
    if (!row?.sealed) throw new Error("OPAQUE server setup is missing");
    return this.box.open(row.sealed, context);
  }

  /** Counts one sign-in attempt for an email and refuses once there have been too many. */
  private async countAttempt(email: string): Promise<void> {
    const limit = await this.settings.get("auth.passwordAttempts");
    const result = await this.limiter.hit(
      `password:${sha256Hex(email)}`,
      limit,
      ATTEMPT_WINDOW_MS,
    );
    if (!result.allowed)
      throw new APIError("TOO_MANY_REQUESTS", {
        code: "TOO_MANY_PASSWORD_ATTEMPTS",
        message:
          "Too many sign-in attempts for this account. Wait 15 minutes, or reset your password.",
      });
  }

  /** Stores a ticket, sealed. */
  private async putTicket(
    id: string,
    kind: "login" | "proof",
    value: unknown,
    lifetimeMs: number,
  ): Promise<void> {
    await this.db.primary.insert(passwordTicket).values({
      id,
      kind,
      sealed: await this.box.seal(
        JSON.stringify(value),
        `password-ticket:${kind}`,
      ),
      expiresAt: new Date(Date.now() + lifetimeMs),
    });
  }

  /** Takes a live ticket of this kind exactly once, or returns `null`. */
  private async takeTicket<T>(
    id: string,
    kind: "login" | "proof",
  ): Promise<T | null> {
    const [row] = await this.db.primary
      .delete(passwordTicket)
      .where(
        and(
          eq(passwordTicket.id, id),
          eq(passwordTicket.kind, kind),
          gt(passwordTicket.expiresAt, new Date()),
        ),
      )
      .returning({ sealed: passwordTicket.sealed });
    if (!row) return null;
    return JSON.parse(
      await this.box.open(row.sealed, `password-ticket:${kind}`),
    ) as T;
  }

  /** HMAC-SHA256 of `text` under the registration key, as base64url. */
  private async mac(text: string): Promise<string> {
    const signature = await crypto.subtle.sign(
      "HMAC",
      this.registrationKey,
      new TextEncoder().encode(text),
    );
    return Buffer.from(signature).toString("base64url");
  }
}

// ---------- Plugin ---------- //

/** One OPAQUE message: unpadded base64url, bounded so nobody can send megabytes. */
const message = z.string().min(16).max(1024).regex(BASE64URL);

/**
 * The three OPAQUE endpoints Better Auth doesn't have. Everything else (sign-up, reset, sign-in,
 * two-factor) is Better Auth's own, given OPAQUE values where it expects a password.
 */
export function opaquePasswords(passwords: OpaquePasswords): BetterAuthPlugin {
  return {
    id: "opaque-passwords",
    endpoints: {
      /** First step of storing a password (sign-up, reset, first-run setup). */
      opaqueRegister: createAuthEndpoint(
        "/opaque/register",
        {
          method: "POST",
          body: z.object({ registrationRequest: message }),
        },
        async (ctx) =>
          ctx.json(await passwords.register(ctx.body.registrationRequest)),
      ),

      /** First step of proving a password. */
      opaqueLogin: createAuthEndpoint(
        "/opaque/login",
        {
          method: "POST",
          body: z.object({
            email: z.string().max(320),
            startLoginRequest: message,
          }),
        },
        async (ctx) =>
          ctx.json(
            await passwords.startLogin(
              ctx.body.email,
              ctx.body.startLoginRequest,
            ),
          ),
      ),

      /** Last step of proving a password: answers with a proof to sign in with. */
      opaqueLoginFinish: createAuthEndpoint(
        "/opaque/login/finish",
        {
          method: "POST",
          body: z.object({
            loginId: z.string().max(100),
            finishLoginRequest: message,
          }),
        },
        async (ctx) => {
          const proof = await passwords.finishLogin(
            ctx.body.loginId,
            ctx.body.finishLoginRequest,
          );
          if (!proof)
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_EMAIL_OR_PASSWORD",
              message: "Invalid email or password",
            });
          return ctx.json({ proof });
        },
      ),
    },
  };
}

// ---------- Helpers ---------- //

/** Splits a stored credential into its identifier and record, or `null` if it isn't OPAQUE. */
function parseStored(
  value: string | null | undefined,
): { identifier: string; record: string } | null {
  if (!value?.startsWith(STORED_PREFIX)) return null;
  const [identifier, record] = value.slice(STORED_PREFIX.length).split("$");
  return identifier && record ? { identifier, record } : null;
}

/** 32 random bytes as base64url. */
function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
    "base64url",
  );
}

/** SHA-256 of text, as hex. */
function sha256Hex(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** Compares two strings in constant time. */
function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}
