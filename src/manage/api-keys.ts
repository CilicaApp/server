import { BlockList, isIPv6 } from "node:net";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import {
  randomToken,
  type SecretBox,
  safeEqual,
  sha256Hex,
  hmacHex,
} from "../crypto/secret-box.ts";
import type { Database } from "../db/database.ts";
import { apiKey, serviceAccount } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Scope } from "./scopes.ts";

/** Every key starts with this, so leaked keys are easy to spot and scan for. */
const KEY_PREFIX = "cilica_";

/** How old a signed request may be. */
const SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

/** A newly made key: the only time its secrets are visible. */
export interface NewApiKey {
  id: string;
  key: string;
  signingSecret?: string;
}

/** A verified caller of the management API. */
export interface ApiCaller {
  serviceAccountId: string;
  keyId: string;
  scopes: Set<Scope>;
  requireSignature: boolean;
  signingSecret: string | null;
}

/** The request details a signature covers. */
export interface SignedRequest {
  method: string;
  pathWithQuery: string;
  body: Uint8Array;
  timestamp: string | undefined;
  signature: string | undefined;
}

/**
 * Service accounts and their API keys (plan §14). Keys are `cilica_<prefix>.<secret>`; only a
 * SHA-256 of the secret is stored. Keys can expire, be limited to IP ranges, be rotated with an
 * overlap (make the new key, then revoke the old one), and can require every request to be signed
 * with HMAC-SHA256 over the timestamp, method, path and body.
 */
export class ApiKeys {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly audit: AuditLog,
  ) {}

  /** Creates a service account. */
  async createServiceAccount(
    input: { name: string; description?: string },
    actor: Actor,
  ) {
    const [row] = await this.db.primary
      .insert(serviceAccount)
      .values({
        name: input.name,
        description: input.description ?? "",
        createdBy: actor.id,
      })
      .returning();
    await this.audit.record(actor, {
      action: "service_account.create",
      targetType: "service_account",
      targetId: row!.id,
      after: { name: input.name },
    });
    return row!;
  }

  /** Lists service accounts with their keys (never their secrets). */
  async list() {
    const accounts = await this.db.primary
      .select()
      .from(serviceAccount)
      .orderBy(desc(serviceAccount.createdAt));
    const keys = await this.db.primary
      .select({
        id: apiKey.id,
        serviceAccountId: apiKey.serviceAccountId,
        prefix: apiKey.prefix,
        scopes: apiKey.scopes,
        allowedIps: apiKey.allowedIps,
        requireSignature: apiKey.requireSignature,
        expiresAt: apiKey.expiresAt,
        lastUsedAt: apiKey.lastUsedAt,
        createdAt: apiKey.createdAt,
        revokedAt: apiKey.revokedAt,
      })
      .from(apiKey)
      .orderBy(desc(apiKey.createdAt));
    return accounts.map((account) => ({
      ...account,
      keys: keys.filter((key) => key.serviceAccountId === account.id),
    }));
  }

  /** Disables a service account; its keys stop working at once. */
  async disableServiceAccount(id: string, actor: Actor): Promise<void> {
    const [row] = await this.db.primary
      .update(serviceAccount)
      .set({ disabledAt: new Date() })
      .where(and(eq(serviceAccount.id, id), isNull(serviceAccount.disabledAt)))
      .returning({ id: serviceAccount.id });
    if (!row)
      throw HttpError.notFound(
        "There's no active service account with that id.",
      );
    await this.audit.record(actor, {
      action: "service_account.disable",
      targetType: "service_account",
      targetId: id,
    });
  }

  /** Makes a key for a service account. The returned secrets are never shown again. */
  async createKey(
    serviceAccountId: string,
    input: {
      scopes: Scope[];
      allowedIps?: string[];
      requireSignature?: boolean;
      expiresAt?: Date;
    },
    actor: Actor,
  ): Promise<NewApiKey> {
    // Validate IP ranges up front, so a typo can't lock the key out silently
    for (const range of input.allowedIps ?? []) parseCidr(range);

    // Generate the key, and a signing secret if signatures are required
    const prefix = randomToken(9).replace(/[-_]/g, "x").toLowerCase();
    const secret = randomToken(32);
    const signingSecret = input.requireSignature ? randomToken(32) : undefined;
    const [row] = await this.db.primary
      .insert(apiKey)
      .values({
        serviceAccountId,
        prefix,
        secretHash: sha256Hex(secret),
        scopes: input.scopes,
        allowedIps: input.allowedIps ?? [],
        requireSignature: input.requireSignature ?? false,
        signingSecret: signingSecret
          ? await this.box.seal(signingSecret, `api-key-signing:${prefix}`)
          : null,
        expiresAt: input.expiresAt,
      })
      .returning({ id: apiKey.id });
    await this.audit.record(actor, {
      action: "api_key.create",
      targetType: "service_account",
      targetId: serviceAccountId,
      after: { keyId: row!.id, prefix, scopes: input.scopes },
    });
    return {
      id: row!.id,
      key: `${KEY_PREFIX}${prefix}.${secret}`,
      signingSecret,
    };
  }

  /** Revokes a key. */
  async revokeKey(keyId: string, actor: Actor): Promise<void> {
    const [row] = await this.db.primary
      .update(apiKey)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKey.id, keyId), isNull(apiKey.revokedAt)))
      .returning({
        prefix: apiKey.prefix,
        serviceAccountId: apiKey.serviceAccountId,
      });
    if (!row) throw HttpError.notFound("There's no active key with that id.");
    await this.audit.record(actor, {
      action: "api_key.revoke",
      targetType: "service_account",
      targetId: row.serviceAccountId,
      after: { keyId, prefix: row.prefix },
    });
  }

  /**
   * Checks a presented key: it must exist, match, be unexpired and unrevoked, belong to an enabled
   * service account, and be used from an allowed address. Every failure gives the same answer, so
   * callers can't tell which part was wrong.
   */
  async verify(presented: string, ip: string | undefined): Promise<ApiCaller> {
    const refused = HttpError.unauthorized(
      "That API key isn't valid. Check it's copied in full and hasn't been revoked.",
    );

    // Parse cilica_<prefix>.<secret>
    if (!presented.startsWith(KEY_PREFIX)) throw refused;
    const [prefix, secret] = presented.slice(KEY_PREFIX.length).split(".");
    if (!prefix || !secret) throw refused;

    // Look up by prefix and compare hashes in constant time
    const [row] = await this.db.primary
      .select({ key: apiKey, disabledAt: serviceAccount.disabledAt })
      .from(apiKey)
      .innerJoin(serviceAccount, eq(serviceAccount.id, apiKey.serviceAccountId))
      .where(eq(apiKey.prefix, prefix));
    if (!row || !safeEqual(row.key.secretHash, sha256Hex(secret)))
      throw refused;
    if (
      row.key.revokedAt ||
      row.disabledAt ||
      (row.key.expiresAt && row.key.expiresAt < new Date())
    )
      throw refused;

    // Address restrictions
    if (
      row.key.allowedIps.length > 0 &&
      !(ip && ipAllowed(ip, row.key.allowedIps))
    )
      throw refused;

    // Note use at most once a minute
    if (
      !row.key.lastUsedAt ||
      Date.now() - row.key.lastUsedAt.getTime() > 60_000
    ) {
      await this.db.primary
        .update(apiKey)
        .set({ lastUsedAt: new Date() })
        .where(eq(apiKey.id, row.key.id));
    }
    return {
      serviceAccountId: row.key.serviceAccountId,
      keyId: row.key.id,
      scopes: new Set(row.key.scopes as Scope[]),
      requireSignature: row.key.requireSignature,
      signingSecret: row.key.signingSecret
        ? await this.box.open(
            row.key.signingSecret,
            `api-key-signing:${prefix}`,
          )
        : null,
    };
  }

  /** Throws unless the request carries a fresh, valid signature for this caller. */
  verifySignature(caller: ApiCaller, request: SignedRequest): void {
    if (!caller.requireSignature) return;
    const timestamp = Number(request.timestamp);
    if (
      !caller.signingSecret ||
      !request.signature ||
      !Number.isFinite(timestamp) ||
      Math.abs(Date.now() - timestamp) > SIGNATURE_WINDOW_MS
    ) {
      throw HttpError.unauthorized(
        "This key requires signed requests. Send X-Cilica-Timestamp (milliseconds) and X-Cilica-Signature.",
      );
    }
    const expected = hmacHex(
      caller.signingSecret,
      `${request.timestamp}\n${request.method}\n${request.pathWithQuery}\n${sha256Hex(request.body)}`,
    );
    if (!safeEqual(expected, request.signature.toLowerCase()))
      throw HttpError.unauthorized(
        "The request signature doesn't match. Check the signing secret and what's signed.",
      );
  }
}

// ---------- IP ranges ---------- //

/** Parses `address/bits` (or a bare address) into its parts, or throws a 400. */
function parseCidr(range: string): {
  address: string;
  bits: number;
  family: "ipv4" | "ipv6";
} {
  const [address, bits] = range.split("/");
  const family = address && isIPv6(address) ? "ipv6" : "ipv4";
  const max = family === "ipv6" ? 128 : 32;
  const prefix = bits === undefined ? max : Number(bits);
  if (!address || !Number.isInteger(prefix) || prefix < 0 || prefix > max)
    throw HttpError.badRequest(
      `"${range}" isn't an IP range. Use a form like 203.0.113.0/24.`,
    );
  return { address, bits: prefix, family };
}

/** Whether `ip` falls inside any of the ranges. */
function ipAllowed(ip: string, ranges: string[]): boolean {
  const list = new BlockList();
  for (const range of ranges) {
    const { address, bits, family } = parseCidr(range);
    list.addSubnet(address, bits, family);
  }
  const normalized = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  return list.check(normalized, isIPv6(normalized) ? "ipv6" : "ipv4");
}
