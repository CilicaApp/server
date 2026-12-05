import { and, eq, isNull } from "drizzle-orm";
import {
  linkSessionMessage,
  ROLE,
  verifyEd25519,
  verifyGuestCertificate,
} from "../crypto/signatures.ts";
import { deriveKey, hmacHex, safeEqual } from "../crypto/secret-box.ts";
import type { Database } from "../db/database.ts";
import { lockActorId } from "../db/locks.ts";
import {
  device,
  linkGuest,
  shareLink,
  space,
  user,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Limiter } from "../limits/limiter.ts";
import type { Settings } from "../settings/settings.ts";

// ---------- Limits ---------- //

/** How long a link session lasts before the page proves the link again. */
const SESSION_MS = 12 * 60 * 60 * 1000;

/** How long a session challenge stays valid. */
const CHALLENGE_MS = 5 * 60 * 1000;

/** Sessions one address may open per ten minutes. */
const SESSIONS_PER_WINDOW = 60;

/** Guests one link may vouch for per hour. */
const GUESTS_PER_HOUR = 50;

/** Prefix that tells a link session token from a device session's bearer token. */
export const LINK_TOKEN_PREFIX = "cilica-link.";

// ---------- Types ---------- //

/** Who a link session belongs to: the link, and the guest (or anonymous viewer) using it. */
export interface LinkSession {
  linkId: string;
  /** The guest's id for an editing guest, or a random id for someone only viewing. */
  actorId: string;
  /** Whether `actorId` is a guest the link vouched for (and so may write and share presence). */
  guest: boolean;
  expiresAt: number;
}

/** A link that's on, with what access checks need. */
export interface ActiveLink {
  id: string;
  spaceId: string;
  role: number;
  signPk: Uint8Array;
  ownerId: string;
  epoch: number;
}

// ---------- Link access ---------- //

/**
 * Opening a shared link without an account (crypto.md §16). The visitor proves they hold the link
 * by signing a challenge with the key the link secret derives, so the server checks the link
 * without ever seeing the secret. Someone editing also registers a guest key the link vouched for;
 * every envelope they write is signed with it. Sessions are HMAC tokens, and every request checks
 * again that the link is still on and what it allows.
 */
export class LinkAccess {
  private constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly limiter: Limiter,
    private readonly key: Uint8Array<ArrayBuffer>,
  ) {}

  /** Builds the service, deriving its token key from the master key. */
  static async create(
    db: Database,
    settings: Settings,
    limiter: Limiter,
    masterKey: Uint8Array<ArrayBuffer>,
  ): Promise<LinkAccess> {
    return new LinkAccess(
      db,
      settings,
      limiter,
      await deriveKey(masterKey, "link-sessions"),
    );
  }

  /**
   * What anyone with the link's address may know before opening it: whether it's on, its space
   * (needed to derive the link's signing key), its role and who shared it.
   */
  async info(linkId: string) {
    const [row] = await this.db.primary
      .select({
        id: shareLink.id,
        spaceId: shareLink.spaceId,
        role: shareLink.role,
        disabledAt: shareLink.disabledAt,
        ownerName: user.name,
      })
      .from(shareLink)
      .innerJoin(space, eq(space.id, shareLink.spaceId))
      .innerJoin(user, eq(user.id, space.ownerId))
      .where(eq(shareLink.id, linkId));
    if (!row || row.disabledAt || !(await this.offered()))
      throw HttpError.notFound(
        "This link was turned off, or never existed. Ask whoever shared it for a new one.",
      );
    // The space id is the salt the link's signing key derives with (crypto.md §16)
    return {
      id: row.id,
      spaceId: row.spaceId,
      role: row.role === ROLE.editor ? "editor" : "viewer",
      ownerName: row.ownerName,
    };
  }

  /** A challenge to sign with the link's key: issue time then MAC. */
  challenge(linkId: string): Uint8Array {
    const issuedAt = Buffer.alloc(8);
    issuedAt.writeBigUInt64BE(BigInt(Date.now()));
    const mac = Buffer.from(
      hmacHex(
        this.key,
        Buffer.concat([issuedAt, Buffer.from(`challenge:${linkId}`)]),
      ),
      "hex",
    );
    return new Uint8Array(Buffer.concat([issuedAt, mac]));
  }

  /**
   * Opens a session after the visitor signed a recent challenge with the link's key. For a link
   * that lets people edit, a guest key vouched for by the link may come along; that guest is who
   * the session writes as. Returns the token and the space key wrapped by the link.
   */
  async open(
    linkId: string,
    input: {
      challenge: Uint8Array;
      signature: Uint8Array;
      guest?: { id: string; signPk: Uint8Array; certificate: Uint8Array };
    },
    ip: string,
  ) {
    // A recent challenge of ours, signed with the link's key
    const rate = await this.limiter.hit(
      `link:session:${ip}`,
      SESSIONS_PER_WINDOW,
      10 * 60 * 1000,
    );
    if (!rate.allowed)
      throw HttpError.tooManyRequests(rate.retryAfterMs / 1000);
    this.checkChallenge(linkId, input.challenge);
    const link = await this.active(linkId);
    if (!link)
      throw HttpError.notFound(
        "This link was turned off, or never existed. Ask whoever shared it for a new one.",
      );
    if (
      !(await verifyEd25519(
        link.signPk,
        input.signature,
        linkSessionMessage(linkId, input.challenge),
      ))
    )
      throw HttpError.forbidden(
        "This link is incomplete. Copy the whole link and try again.",
      );

    // An editing guest's key must be vouched for by this link
    let actorId: string = Bun.randomUUIDv7();
    let guest = false;
    if (input.guest) {
      if (link.role < ROLE.editor)
        throw HttpError.forbidden("This link only lets people view the note.");
      const fields = await verifyGuestCertificate(
        input.guest.certificate,
        link.signPk,
      );
      if (
        !fields ||
        fields.spaceId !== link.spaceId ||
        fields.linkId !== linkId ||
        fields.guestId !== input.guest.id.toLowerCase() ||
        Buffer.compare(
          Buffer.from(fields.signPk),
          Buffer.from(input.guest.signPk),
        ) !== 0
      )
        throw HttpError.badRequest(
          "That guest key isn't vouched for by this link.",
          "bad_certificate",
        );
      await this.registerGuest(
        link,
        fields.guestId,
        input.guest.signPk,
        input.guest.certificate,
      );
      actorId = fields.guestId;
      guest = true;
    }

    const session: LinkSession = {
      linkId,
      actorId,
      guest,
      expiresAt: Date.now() + SESSION_MS,
    };
    const [wrapped] = await this.db.primary
      .select({ wrap: shareLink.wrap, wrapEpoch: shareLink.wrapEpoch })
      .from(shareLink)
      .where(eq(shareLink.id, linkId));
    return {
      token: this.issue(session),
      role: link.role,
      spaceId: link.spaceId,
      actorId,
      guest,
      expiresAt: new Date(session.expiresAt).toISOString(),
      wrap: wrapped!.wrap,
      wrapEpoch: wrapped!.wrapEpoch,
    };
  }

  /** Reads a session token, or returns `null` if it's forged or expired. */
  read(token: string): LinkSession | null {
    if (!token.startsWith(LINK_TOKEN_PREFIX)) return null;
    const [encoded, mac] = token.slice(LINK_TOKEN_PREFIX.length).split(".");
    if (!encoded || !mac) return null;
    const body = Buffer.from(encoded, "base64url").toString();
    if (!safeEqual(mac, hmacHex(this.key, `session:${body}`))) return null;
    const [linkId, actorId, guest, expires] = body.split(".");
    if (!linkId || !actorId || Number(expires) < Date.now()) return null;
    return {
      linkId,
      actorId,
      guest: guest === "1",
      expiresAt: Number(expires),
    };
  }

  /** The link if it's on and the server still offers links, with its space's owner and epoch. */
  async active(linkId: string): Promise<ActiveLink | null> {
    if (!(await this.offered())) return null;
    const [row] = await this.db.primary
      .select({
        id: shareLink.id,
        spaceId: shareLink.spaceId,
        role: shareLink.role,
        signPk: shareLink.signPk,
        ownerId: space.ownerId,
        epoch: space.epoch,
      })
      .from(shareLink)
      .innerJoin(space, eq(space.id, shareLink.spaceId))
      .where(and(eq(shareLink.id, linkId), isNull(shareLink.disabledAt)));
    return row ?? null;
  }

  /** Whether links work on this server right now. */
  private async offered(): Promise<boolean> {
    return (
      (await this.settings.get("sharing.enabled")) &&
      (await this.settings.get("sharing.links"))
    );
  }

  /** Signs a session into a token. */
  private issue(session: LinkSession): string {
    const body = `${session.linkId}.${session.actorId}.${session.guest ? 1 : 0}.${session.expiresAt}`;
    return `${LINK_TOKEN_PREFIX}${Buffer.from(body).toString("base64url")}.${hmacHex(this.key, `session:${body}`)}`;
  }

  /** Throws unless the challenge is ours, for this link, and recent. */
  private checkChallenge(linkId: string, challenge: Uint8Array): void {
    const buffer = Buffer.from(challenge);
    if (buffer.byteLength !== 40)
      throw HttpError.badRequest(
        "That challenge isn't valid. Open the link again.",
      );
    const expected = hmacHex(
      this.key,
      Buffer.concat([
        buffer.subarray(0, 8),
        Buffer.from(`challenge:${linkId}`),
      ]),
    );
    if (
      !safeEqual(expected, buffer.subarray(8).toString("hex")) ||
      Date.now() - Number(buffer.readBigUInt64BE(0)) > CHALLENGE_MS
    )
      throw HttpError.badRequest(
        "That challenge has expired. Open the link again.",
      );
  }

  /**
   * Records a guest the link vouched for, or notes it's back. A guest id is bound to its link and
   * key, and is never a device's: clients would read a guest with a device's id as that device
   * (crypto.md §16).
   */
  private async registerGuest(
    link: ActiveLink,
    guestId: string,
    signPk: Uint8Array,
    certificate: Uint8Array,
  ): Promise<void> {
    const [existing] = await this.db.primary
      .select({ linkId: linkGuest.linkId, signPk: linkGuest.signPk })
      .from(linkGuest)
      .where(eq(linkGuest.id, guestId));
    if (existing) {
      if (
        existing.linkId !== link.id ||
        Buffer.compare(Buffer.from(existing.signPk), Buffer.from(signPk)) !== 0
      )
        throw guestIdTaken();
      await this.db.primary
        .update(linkGuest)
        .set({ lastSeenAt: new Date() })
        .where(eq(linkGuest.id, guestId));
      return;
    }
    const rate = await this.limiter.hit(
      `link:guests:${link.id}`,
      GUESTS_PER_HOUR,
      60 * 60 * 1000,
    );
    if (!rate.allowed)
      throw HttpError.tooManyRequests(rate.retryAfterMs / 1000);

    // Never a device's id, and never one another guest took meanwhile. The id is locked until
    // this commits, so a device can't register with it in between
    await this.db.primary.transaction(async (tx) => {
      await lockActorId(tx, guestId);
      const [taken] = await tx
        .select({ id: device.id })
        .from(device)
        .where(eq(device.id, guestId));
      if (taken) throw guestIdTaken();
      const inserted = await tx
        .insert(linkGuest)
        .values({
          id: guestId,
          linkId: link.id,
          spaceId: link.spaceId,
          signPk,
          certificate,
        })
        .onConflictDoNothing()
        .returning({ id: linkGuest.id });
      if (inserted.length === 0) throw guestIdTaken();
    });
  }
}

/** A guest id that's another guest's or a device's: the page makes a new one when opened again. */
function guestIdTaken(): HttpError {
  return HttpError.conflict(
    "That guest id is taken. Open the link again.",
    "guest_exists",
  );
}
