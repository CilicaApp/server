import { and, asc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import { SignupPolicy } from "../auth/signup-policy.ts";
import {
  ROLE,
  shareMemberMessage,
  verifyEd25519,
  verifyLinkCertificate,
} from "../crypto/signatures.ts";
import type { Database, Db } from "../db/database.ts";
import {
  accountKey,
  accountRotation,
  device,
  linkGuest,
  member,
  shareLink,
  shareLinkCertificate,
  space,
  spaceEpochChain,
  spaceGrant,
  spaceInvite,
  spaceMember,
  syncBlob,
  syncDoc,
  syncDocUpdate,
  syncRecord,
  user,
} from "../db/schema/index.ts";
import type { EmailOutbox } from "../email/outbox.ts";
import type { EmailTemplates } from "../email/templates.ts";
import { HttpError } from "../http/errors.ts";
import { assertWrapped, type GrantInput, type Keys } from "../keys/keys.ts";
import type { Limiter } from "../limits/limiter.ts";
import type { Entitlements } from "../plans/entitlements.ts";
import type { Realtime } from "../realtime/realtime.ts";
import type { Settings } from "../settings/settings.ts";
import type { BlobStore } from "../storage/blob-store.ts";
import { blobKey } from "../sync/sync.ts";
import type { Webhooks } from "../webhooks/webhooks.ts";

// ---------- Limits ---------- //

/** People one account may add by email per hour, and per day (directory lookups). */
const PEOPLE_PER_HOUR = 30;
const PEOPLE_PER_DAY = 200;

/**
 * Searches one account may make among the people in its organisations, per minute and per day.
 * Typing makes several, so they don't count against adding people by email.
 */
const SEARCHES_PER_MINUTE = 60;
const SEARCHES_PER_DAY = 2000;

/** Most people one search suggests. */
const SEARCH_RESULTS = 10;

/** Notes one account may start sharing per hour. */
const SHARES_PER_HOUR = 60;

/** Most people in one shared note. */
const MAX_MEMBERS = 100;

/** Most open invites in one shared note. */
const MAX_INVITES = 50;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ---------- Types ---------- //

/** The roles a person or link can be given; owner is only ever transferred. */
const SHAREABLE = [ROLE.viewer, ROLE.editor] as const;

/** A new epoch for a shared space, with the link's key re-wrapped when one is on. */
export interface SharedRotationInput {
  epoch: number;
  grants: GrantInput[];
  wrappedPrevious: Uint8Array;
  link?: { wrap: Uint8Array; sealedSecret: Uint8Array };
}

/** A new link for a shared space (crypto.md §6, §16). */
export interface LinkInput {
  id: string;
  role: number;
  certificate: Uint8Array;
  wrap: Uint8Array;
  sealedSecret: Uint8Array;
  epoch: number;
}

/**
 * The owner's statement that they added someone with a role, signed by one of their devices
 * (`shareMemberMessage`). The owner's devices check it before wrapping the key for that person.
 */
export interface MemberStatement {
  deviceId: string;
  atMs: number;
  signature: Uint8Array;
}

/**
 * A new role for someone in a shared space. Someone who holds the key gets it again for the new
 * role (`grant`); someone still waiting for it gets a fresh statement for the new role
 * (`added`) and no key, which comes through `pending` once the owner's device checks it.
 */
export interface RoleChange {
  userId: string;
  role: number;
  grant?: GrantInput & { epoch: number };
  added?: MemberStatement;
}

/** Someone's public identity, as clients need it to wrap keys and check signatures. */
export interface PersonKeys {
  signPk: Uint8Array;
  encPk: Uint8Array;
  generation: number;
  rotations: Array<{ statement: Uint8Array; previous: Uint8Array }>;
}

/** Someone in one of the caller's organisations who can be shared with. */
export interface PersonSuggestion {
  userId: string;
  name: string;
  email: string;
}

/**
 * What adding someone by email did: they joined (an account with keys), were invited (an account
 * still setting up, or a new one where sign-up is open and the owner chose to invite), or nothing,
 * because there's no account with that email (`canSignUp` says whether an invite could help).
 */
export type AddedPerson =
  | {
      member: {
        userId: string;
        name: string;
        email: string;
        role: number;
        epoch: number;
        keys: PersonKeys | null;
      };
    }
  | {
      invite: {
        id: string;
        email: string;
        role: number;
        expiresAt: Date;
      };
    }
  | { noAccount: { email: string; canSignUp: boolean } };

/** A shared space someone left by `leaveAll`, and its owner, who owes it a new key. */
export interface LeftSpace {
  spaceId: string;
  ownerId: string;
}

/** The services sharing builds on. */
export interface SharingDeps {
  db: Database;
  keys: Keys;
  audit: AuditLog;
  entitlements: Entitlements;
  settings: Settings;
  limiter: Limiter;
  outbox: EmailOutbox;
  templates: EmailTemplates;
  webhooks: Webhooks;
  realtime: Realtime;
  blobs: BlobStore;
  publicUrl: URL;
}

// ---------- Sharing ---------- //

/**
 * Shared notes (plan §9): each is its own space with members and roles, invites for people
 * without an account, one optional link, and key rotation whenever someone who held the key
 * shouldn't get new content.
 *
 * Only the owner manages sharing (people, roles, the link, ownership); editors edit and viewers
 * read. The server keeps public keys, signatures and sealed keys it can't open, and checks every
 * signature it can, so a stolen session alone can't hand anyone a key.
 */
export class Sharing {
  constructor(private readonly deps: SharingDeps) {}

  // ---------- Availability ---------- //

  /** Whether this server offers sharing, links and live collaboration, for the capabilities document. */
  async feature(name: "sharing" | "linkSharing" | "collaboration") {
    const settings = this.deps.settings;
    if (!(await settings.get("sharing.enabled"))) return null;
    if (name === "linkSharing" && !(await settings.get("sharing.links")))
      return null;
    if (
      name === "collaboration" &&
      !(await settings.get("sharing.collaboration"))
    )
      return null;
    return {};
  }

  /** Throws unless this server and the owner's plan allow `feature`. */
  private async assertOffered(
    ownerId: string,
    feature: "sharing" | "linkSharing",
  ): Promise<void> {
    if (!(await this.feature(feature)))
      throw new HttpError(
        503,
        "sharing_unavailable",
        feature === "sharing"
          ? "Sharing is turned off on this server. Ask whoever runs it."
          : "Sharing by link is turned off on this server. Add people by email instead.",
      );
    const { features } = await this.deps.entitlements.forUser(ownerId);
    // Plans from before links had their own switch follow the sharing one
    const links = features.linkSharing ?? features.sharing;
    if (!features.sharing || (feature === "linkSharing" && !links))
      throw new HttpError(
        402,
        "not_included",
        feature === "sharing"
          ? "Your plan doesn't include sharing. Upgrade your plan to share notes."
          : "Your plan doesn't include sharing by link. Upgrade your plan, or add people by email.",
      );
  }

  /**
   * Whether someone has anything shared with them: a membership, or an open invite to their
   * verified email. A free account like that can still open the web editor, for what's shared.
   */
  async hasSharedAccess(userId: string): Promise<boolean> {
    const [row] = await this.deps.db.primary
      .select({
        shared: sql<boolean>`exists (select 1 from space_member m join space s on s.id = m.space_id where m.user_id = ${userId} and s.kind = 'shared')
          or exists (select 1 from space_invite i join "user" u on lower(u.email) = i.email where u.id = ${userId} and u.email_verified and i.accepted_at is null and i.cancelled_at is null and i.expires_at > now())`,
      })
      .from(user)
      .where(eq(user.id, userId));
    return row?.shared === true;
  }

  /** Whether presence may be relayed in a space: the server allows it and the owner's plan includes it. */
  async collaborationAllowed(ownerId: string, kind: string): Promise<boolean> {
    if (!(await this.deps.settings.get("sharing.collaboration"))) return false;
    if (kind === "personal") return true;
    const { features } = await this.deps.entitlements.forUser(ownerId);
    return (features.collaboration ?? features.sharing) === true;
  }

  // ---------- Starting and stopping ---------- //

  /**
   * Starts sharing a note: a new space owned by the person, with its epoch-0 key granted to them
   * as owner and signed by this device. The device then uploads the note into it.
   */
  async create(
    userId: string,
    deviceId: string,
    input: {
      spaceId: string;
      grant: { wrapped: Uint8Array; signature: Uint8Array };
    },
  ): Promise<void> {
    await this.assertOffered(userId, "sharing");
    await this.limit(`share:create:${userId}`, SHARES_PER_HOUR, HOUR);
    const actor = await this.deps.keys.currentDevice(userId, deviceId);
    await this.deps.keys.assertGrant(
      input.spaceId,
      0,
      { ...input.grant, userId, role: ROLE.owner },
      actor,
    );

    await this.deps.db.primary.transaction(async (tx) => {
      const created = await tx
        .insert(space)
        .values({
          id: input.spaceId,
          kind: "shared",
          ownerId: userId,
          epoch: 0,
        })
        .onConflictDoNothing()
        .returning({ id: space.id });
      if (created.length === 0)
        throw HttpError.conflict(
          "That note is already shared.",
          "space_exists",
        );
      await tx.insert(spaceMember).values({
        spaceId: input.spaceId,
        userId,
        role: ROLE.owner,
        addedBy: userId,
      });
      await tx.insert(spaceGrant).values({
        spaceId: input.spaceId,
        userId,
        epoch: 0,
        role: ROLE.owner,
        wrapped: input.grant.wrapped,
        grantedBy: deviceId,
        signature: input.grant.signature,
      });
      await this.deps.audit.record(
        { type: "user", id: userId },
        {
          action: "share.create",
          targetType: "space",
          targetId: input.spaceId,
        },
        tx,
      );
    });
    await this.deps.webhooks.emit("share.created", {
      spaceId: input.spaceId,
      ownerId: userId,
    });
  }

  /**
   * Stops sharing: the space and everything stored in it go, and every member and link loses
   * access at once. The owner's device moves the note back into their own space first; everyone
   * else's devices remove their copy when they next look at what's shared with them.
   */
  async stop(userId: string, spaceId: string): Promise<void> {
    const shared = await this.ownedSpace(userId, spaceId);
    await this.deleteSpace(shared.id, shared.ownerId, {
      type: "user",
      id: userId,
    });
  }

  /** Deletes a shared space with its stored data, telling everyone who was in it. */
  private async deleteSpace(
    spaceId: string,
    ownerId: string,
    actor: Actor,
  ): Promise<void> {
    const db = this.deps.db.primary;
    const members = await this.memberIds(spaceId);
    const links = await db
      .select({ id: shareLink.id })
      .from(shareLink)
      .where(eq(shareLink.spaceId, spaceId));
    const blobs = await db
      .select({ id: syncBlob.id })
      .from(syncBlob)
      .where(eq(syncBlob.spaceId, spaceId));
    const snapshots = await db
      .select({ key: syncDoc.snapshotBlob })
      .from(syncDoc)
      .where(eq(syncDoc.spaceId, spaceId));

    await db.transaction(async (tx) => {
      // Partitioned tables have no foreign keys; the rest cascade from the space
      await tx.delete(syncRecord).where(eq(syncRecord.spaceId, spaceId));
      await tx.delete(syncDocUpdate).where(eq(syncDocUpdate.spaceId, spaceId));
      await tx.delete(space).where(eq(space.id, spaceId));
      await this.deps.audit.record(
        actor,
        {
          action: "share.stop",
          targetType: "space",
          targetId: spaceId,
          before: { ownerId, members: members.length },
        },
        tx,
      );
    });

    // Then the bytes, and every open connection
    for (const row of blobs)
      await this.deps.blobs.delete(blobKey(spaceId, row.id));
    for (const row of snapshots)
      if (row.key) await this.deps.blobs.delete(row.key);
    await this.deps.realtime.revoke({ spaceId });
    for (const link of links)
      await this.deps.realtime.revoke({ linkId: link.id });
    for (const memberId of members)
      await this.deps.realtime.sharesChanged(memberId);
    await this.deps.webhooks.emit("share.deleted", { spaceId, ownerId });
  }

  // ---------- Reading ---------- //

  /**
   * Notes shared with the person, and invites waiting for them to set up encryption. Invites to
   * their verified email become memberships first, once they have keys.
   */
  async list(userId: string) {
    await this.claimInvitesFor(userId);
    const db = this.deps.db.primary;
    const owner = sql<string>`(select name from "user" where id = ${space.ownerId})`;
    const rows = await db
      .select({
        spaceId: space.id,
        role: spaceMember.role,
        epoch: space.epoch,
        ownerId: space.ownerId,
        ownerName: owner,
        rotationNeeded: space.rotationNeeded,
        createdAt: space.createdAt,
        hasKey: sql<boolean>`exists (select 1 from space_grant g where g.space_id = ${space.id} and g.user_id = ${userId} and g.epoch = ${space.epoch})`,
      })
      .from(spaceMember)
      .innerJoin(space, eq(space.id, spaceMember.spaceId))
      .where(and(eq(spaceMember.userId, userId), eq(space.kind, "shared")))
      .orderBy(asc(space.createdAt));

    // Invites the person can't take up until they have keys
    const [me] = await db
      .select({ email: user.email, verified: user.emailVerified })
      .from(user)
      .where(eq(user.id, userId));
    const invites = me?.verified
      ? await db
          .select({
            id: spaceInvite.id,
            spaceId: spaceInvite.spaceId,
            role: spaceInvite.role,
            ownerName: sql<string>`(select name from "user" where id = ${spaceInvite.invitedBy})`,
            createdAt: spaceInvite.createdAt,
            expiresAt: spaceInvite.expiresAt,
          })
          .from(spaceInvite)
          .where(
            and(eq(spaceInvite.email, me.email.toLowerCase()), openInvite()),
          )
      : [];
    return {
      shared: rows.map((row) => ({
        ...row,
        rotationNeeded: row.ownerId === userId ? row.rotationNeeded : false,
      })),
      invites,
    };
  }

  /**
   * Everything a member needs to check who may write in a shared space and to manage it (the
   * owner): every person who has held a key, with their public keys, rotations and certified
   * devices; every grant at every epoch; the link and every certificate it has had; and the
   * guests vouched for by links. Emails and invites only go to the owner.
   */
  async roster(
    viewer: { userId: string } | { linkId: string },
    spaceId: string,
  ) {
    const db = this.deps.db.primary;
    const shared = await this.sharedSpace(spaceId);
    let role: number;
    if ("userId" in viewer) {
      const [membership] = await db
        .select({ role: spaceMember.role })
        .from(spaceMember)
        .where(
          and(
            eq(spaceMember.spaceId, spaceId),
            eq(spaceMember.userId, viewer.userId),
          ),
        );
      if (!membership) throw HttpError.notFound();
      role = membership.role;
    } else {
      role = 0;
    }
    const isOwner = "userId" in viewer && viewer.userId === shared.ownerId;

    // Everyone who is or was in the space
    const members = await db
      .select({
        userId: spaceMember.userId,
        role: spaceMember.role,
        createdAt: spaceMember.createdAt,
      })
      .from(spaceMember)
      .where(eq(spaceMember.spaceId, spaceId));
    const grants = await db
      .select({
        userId: spaceGrant.userId,
        epoch: spaceGrant.epoch,
        role: spaceGrant.role,
        grantedBy: spaceGrant.grantedBy,
        wrapped: spaceGrant.wrapped,
        signature: spaceGrant.signature,
      })
      .from(spaceGrant)
      .where(eq(spaceGrant.spaceId, spaceId))
      .orderBy(asc(spaceGrant.epoch));
    const people = [
      ...new Set([
        ...members.map((m) => m.userId),
        ...grants.map((g) => g.userId),
      ]),
    ];
    const identities = await this.identities(people);

    // Links and their guests
    const links = await db
      .select()
      .from(shareLink)
      .where(eq(shareLink.spaceId, spaceId));
    const certificates = links.length
      ? await db
          .select({
            linkId: shareLinkCertificate.linkId,
            certificate: shareLinkCertificate.certificate,
          })
          .from(shareLinkCertificate)
          .where(
            inArray(
              shareLinkCertificate.linkId,
              links.map((link) => link.id),
            ),
          )
      : [];
    const guests = await db
      .select({
        id: linkGuest.id,
        linkId: linkGuest.linkId,
        signPk: linkGuest.signPk,
        certificate: linkGuest.certificate,
      })
      .from(linkGuest)
      .where(eq(linkGuest.spaceId, spaceId));
    const active = links.find((link) => link.disabledAt === null);
    const invites = isOwner
      ? await db
          .select({
            id: spaceInvite.id,
            email: spaceInvite.email,
            role: spaceInvite.role,
            createdAt: spaceInvite.createdAt,
            expiresAt: spaceInvite.expiresAt,
          })
          .from(spaceInvite)
          .where(and(eq(spaceInvite.spaceId, spaceId), openInvite()))
      : [];

    const memberRoles = new Map(members.map((m) => [m.userId, m]));
    return {
      space: {
        id: shared.id,
        ownerId: shared.ownerId,
        epoch: shared.epoch,
        rotationNeeded: isOwner ? shared.rotationNeeded : false,
        createdAt: shared.createdAt,
      },
      role,
      people: people.map((id) => {
        const identity = identities.get(id);
        const member = memberRoles.get(id);
        return {
          userId: id,
          name: identity?.name ?? "",
          email: isOwner ? (identity?.email ?? null) : null,
          member: member !== undefined,
          role: member?.role ?? null,
          addedAt: member?.createdAt ?? null,
          hasKey: grants.some(
            (g) => g.userId === id && g.epoch === shared.epoch,
          ),
          keys: identity?.keys ?? null,
          devices: identity?.devices ?? [],
        };
      }),
      grants,
      invites,
      link: active
        ? {
            id: active.id,
            role: active.role,
            certificate: active.certificate,
            sealedSecret: active.sealedSecret,
            secretEpoch: active.secretEpoch,
            wrapEpoch: active.wrapEpoch,
            createdAt: active.createdAt,
          }
        : null,
      links: links.map((link) => ({
        id: link.id,
        on: link.disabledAt === null,
        certificates: certificates
          .filter((c) => c.linkId === link.id)
          .map((c) => c.certificate),
      })),
      guests,
    };
  }

  /**
   * Public keys, rotations and certified devices of several accounts, by id. A removed device
   * comes with the removing device's signed statement (crypto.md §21), `null` for removals made
   * before statements existed: clients believe a removal only on a statement that verifies.
   */
  private async identities(userIds: string[]) {
    const out = new Map<
      string,
      {
        name: string;
        email: string;
        keys: PersonKeys | null;
        devices: Array<{
          id: string;
          signPk: Uint8Array;
          encPk: Uint8Array;
          certificate: Uint8Array;
          certifiedAtMs: number;
          generation: number;
          removed: boolean;
          removal: {
            deviceId: string;
            atMs: number;
            signature: Uint8Array;
          } | null;
        }>;
      }
    >();
    if (userIds.length === 0) return out;
    const db = this.deps.db.primary;
    const people = await db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        signPk: accountKey.signPk,
        encPk: accountKey.encPk,
        generation: accountKey.generation,
      })
      .from(user)
      .leftJoin(accountKey, eq(accountKey.userId, user.id))
      .where(inArray(user.id, userIds));
    const rotations = await db
      .select({
        userId: accountRotation.userId,
        statement: accountRotation.statement,
        previous: accountRotation.previous,
      })
      .from(accountRotation)
      .where(inArray(accountRotation.userId, userIds))
      .orderBy(asc(accountRotation.generation));
    const devices = await db
      .select({
        userId: device.userId,
        id: device.id,
        signPk: device.signPk,
        encPk: device.encPk,
        certificate: device.certificate,
        certifiedAtMs: device.certifiedAtMs,
        generation: device.generation,
        revokedAt: device.revokedAt,
        removedBy: device.removedBy,
        removedAtMs: device.removedAtMs,
        removalSignature: device.removalSignature,
      })
      .from(device)
      .where(inArray(device.userId, userIds));
    for (const person of people) {
      out.set(person.id, {
        name: person.name,
        email: person.email,
        keys:
          person.signPk && person.encPk
            ? {
                signPk: person.signPk,
                encPk: person.encPk,
                generation: person.generation ?? 0,
                rotations: rotations
                  .filter((r) => r.userId === person.id)
                  .map((r) => ({
                    statement: r.statement,
                    previous: r.previous,
                  })),
              }
            : null,
        devices: devices
          .filter((d) => d.userId === person.id)
          .map(
            ({
              userId: _,
              revokedAt,
              removedBy,
              removedAtMs,
              removalSignature,
              ...rest
            }) => ({
              ...rest,
              removed: revokedAt !== null,
              removal:
                removedBy !== null &&
                removedAtMs !== null &&
                removalSignature !== null
                  ? {
                      deviceId: removedBy,
                      atMs: removedAtMs,
                      signature: removalSignature,
                    }
                  : null,
            }),
          ),
      });
    }
    return out;
  }

  /**
   * What the owner's devices still owe: members waiting for the key at the current epoch (who now
   * have keys of their own), with their verified email and the owner's statement that added them
   * (`null` when there's none: rows from before statements, or someone who held the key and only
   * needs it again), and spaces that need a new key. Invites to accounts that now have keys turn
   * into memberships first.
   */
  async pending(ownerId: string) {
    await this.claimInvitesOf(ownerId);
    const db = this.deps.db.primary;
    const waiting = await db
      .select({
        spaceId: spaceMember.spaceId,
        userId: spaceMember.userId,
        role: spaceMember.role,
        epoch: space.epoch,
        email: user.email,
        addedDevice: spaceMember.addedDevice,
        addedAtMs: spaceMember.addedAtMs,
        addedSignature: spaceMember.addedSignature,
      })
      .from(spaceMember)
      .innerJoin(space, eq(space.id, spaceMember.spaceId))
      .innerJoin(accountKey, eq(accountKey.userId, spaceMember.userId))
      .innerJoin(user, eq(user.id, spaceMember.userId))
      .where(
        and(
          eq(space.ownerId, ownerId),
          eq(space.kind, "shared"),
          sql`not exists (select 1 from space_grant g where g.space_id = ${spaceMember.spaceId} and g.user_id = ${spaceMember.userId} and g.epoch = ${space.epoch})`,
        ),
      );
    const identities = await this.identities([
      ...new Set(waiting.map((row) => row.userId)),
    ]);
    const rotations = await db
      .select({ spaceId: space.id, epoch: space.epoch })
      .from(space)
      .where(
        and(
          eq(space.ownerId, ownerId),
          eq(space.kind, "shared"),
          eq(space.rotationNeeded, true),
        ),
      );
    return {
      grants: waiting.map((row) => ({
        spaceId: row.spaceId,
        userId: row.userId,
        role: row.role,
        epoch: row.epoch,
        email: row.email,
        name: identities.get(row.userId)?.name ?? "",
        keys: identities.get(row.userId)?.keys ?? null,
        added: statementOf(row),
      })),
      rotations,
    };
  }

  // ---------- People ---------- //

  /**
   * Adds someone by email. With an account that has keys they become a member at once and the
   * owner's device wraps the key for them. An account still setting up gets an invite by email
   * that carries no key, and becomes a member once it has keys. With no account at all nothing is
   * created: the answer says so, and whether this server would let them sign up, so the owner can
   * send the note's link instead, or (`invite`, where sign-up is open to them) invite them to sign
   * up. A share invite never gets round the sign-up policy.
   *
   * Rate-limited, since it reveals whether an email has an account, and one with keys: that much
   * is unavoidable, because the key has to be sealed to someone and the owner has to know when
   * nobody can take it.
   *
   * `added` is the owner's statement, signed by one of their devices, that they added this email
   * with this role. It's kept on the membership or invite, and the owner's devices check it
   * before wrapping the key.
   */
  async addPerson(
    ownerId: string,
    spaceId: string,
    input: {
      email: string;
      role: number;
      invite?: boolean;
      added?: MemberStatement;
    },
  ): Promise<AddedPerson> {
    const shared = await this.ownedSpace(ownerId, spaceId);
    await this.assertOffered(ownerId, "sharing");
    assertShareable(input.role);
    const email = input.email.trim().toLowerCase();
    const added = await this.assertAdded(
      ownerId,
      spaceId,
      email,
      input.role,
      input.added,
    );
    await this.limit(`share:people:${ownerId}`, PEOPLE_PER_HOUR, HOUR);
    await this.limit(`share:people-day:${ownerId}`, PEOPLE_PER_DAY, DAY);
    const db = this.deps.db.primary;

    // Nobody shares with themselves
    const [owner] = await db
      .select({ email: user.email, name: user.name })
      .from(user)
      .where(eq(user.id, ownerId));
    if (owner?.email.toLowerCase() === email)
      throw HttpError.badRequest("That's your own email. Add someone else.");
    await this.assertRoom(spaceId);

    // Someone with a verified account and keys joins now
    const [found] = await db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .innerJoin(accountKey, eq(accountKey.userId, user.id))
      .where(
        and(sql`lower(${user.email}) = ${email}`, eq(user.emailVerified, true)),
      );
    if (found) {
      const joined = await db.transaction(async (tx) => {
        await this.assertRoom(spaceId, tx);
        const rows = await tx
          .insert(spaceMember)
          .values({
            spaceId,
            userId: found.id,
            role: input.role,
            addedBy: ownerId,
            ...statementColumns(added),
          })
          .onConflictDoNothing()
          .returning({ userId: spaceMember.userId });
        await this.deps.audit.record(
          { type: "user", id: ownerId },
          {
            action: "share.person_add",
            targetType: "space",
            targetId: spaceId,
            after: { userId: found.id, role: input.role },
          },
          tx,
        );
        return rows.length > 0;
      });
      if (!joined)
        throw HttpError.conflict(
          "They already have access to this note.",
          "already_member",
        );
      const identity = (await this.identities([found.id])).get(found.id);
      await this.deps.realtime.sharesChanged(found.id);
      return {
        member: {
          userId: found.id,
          name: found.name,
          email: found.email,
          role: input.role,
          epoch: shared.epoch,
          keys: identity?.keys ?? null,
        },
      };
    }

    // Nobody with that email: say so, and whether they could sign up, before inviting anyone
    const [account] = await db
      .select({ id: user.id })
      .from(user)
      .where(sql`lower(${user.email}) = ${email}`);
    if (!account) {
      const canSignUp = await new SignupPolicy(this.deps.settings).allows(
        email,
      );
      if (!input.invite) return { noAccount: { email, canSignUp } };
      if (!canSignUp)
        throw new HttpError(
          403,
          "signup_closed",
          "They don't have an account on this server, and it doesn't let them sign up. Send them the note's link instead.",
        );
    }

    // An account still setting up, or someone the owner chose to invite, gets an invite with no key
    return {
      invite: await this.invite(
        ownerId,
        owner?.name ?? "",
        spaceId,
        email,
        input.role,
        added,
      ),
    };
  }

  /**
   * People the caller could share with, found by name or email: only those in an organisation
   * the caller belongs to, with a verified email and keys set up, never the caller. At most
   * `SEARCH_RESULTS`, with their own rate limit, so it can't list anyone outside those
   * organisations or the whole server.
   */
  async searchPeople(
    userId: string,
    query: string,
  ): Promise<PersonSuggestion[]> {
    await this.limit(`share:search:${userId}`, SEARCHES_PER_MINUTE, MINUTE);
    await this.limit(`share:search-day:${userId}`, SEARCHES_PER_DAY, DAY);
    const needle = query.trim().toLowerCase();
    if (needle.length < 2 || needle.length > 100)
      throw HttpError.badRequest(
        "Type between 2 and 100 letters of a name or email to search.",
      );

    // Members of the caller's organisations, matched anywhere in their name or email
    const mine = this.deps.db.primary
      .select({ id: member.organizationId })
      .from(member)
      .where(eq(member.userId, userId));
    return this.deps.db.primary
      .selectDistinct({ userId: user.id, name: user.name, email: user.email })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .innerJoin(accountKey, eq(accountKey.userId, user.id))
      .where(
        and(
          inArray(member.organizationId, mine),
          ne(user.id, userId),
          eq(user.emailVerified, true),
          sql`coalesce(${user.banned}, false) = false`,
          sql`(strpos(lower(${user.name}), ${needle}) > 0 or strpos(lower(${user.email}), ${needle}) > 0)`,
        ),
      )
      .orderBy(asc(user.name), asc(user.email))
      .limit(SEARCH_RESULTS);
  }

  /** Creates or refreshes an invite with the owner's statement, and emails it. */
  private async invite(
    ownerId: string,
    ownerName: string,
    spaceId: string,
    email: string,
    role: number,
    added: MemberStatement,
  ) {
    const db = this.deps.db.primary;
    const days = await this.deps.settings.get("sharing.inviteDays");
    const expiresAt = new Date(Date.now() + days * DAY);

    const [row] = await db.transaction(async (tx) => {
      // Lock the space so invites sent at the same time are counted one after another
      await tx
        .select({ id: space.id })
        .from(space)
        .where(eq(space.id, spaceId))
        .for("update");
      const open = await tx
        .select({ id: spaceInvite.id })
        .from(spaceInvite)
        .where(and(eq(spaceInvite.spaceId, spaceId), openInvite()));
      const existing = await tx
        .update(spaceInvite)
        .set({ role, expiresAt, ...statementColumns(added) })
        .where(
          and(
            eq(spaceInvite.spaceId, spaceId),
            eq(spaceInvite.email, email),
            isNull(spaceInvite.acceptedAt),
            isNull(spaceInvite.cancelledAt),
          ),
        )
        .returning({
          id: spaceInvite.id,
          email: spaceInvite.email,
          role: spaceInvite.role,
          expiresAt: spaceInvite.expiresAt,
        });
      const rows = existing.length
        ? existing
        : await (async () => {
            if (open.length >= MAX_INVITES)
              throw HttpError.conflict(
                "This note has as many invites waiting as it can. Cancel some first.",
                "too_many_invites",
              );
            return tx
              .insert(spaceInvite)
              .values({
                spaceId,
                email,
                role,
                invitedBy: ownerId,
                expiresAt,
                ...statementColumns(added),
              })
              .returning({
                id: spaceInvite.id,
                email: spaceInvite.email,
                role: spaceInvite.role,
                expiresAt: spaceInvite.expiresAt,
              });
          })();
      await this.deps.audit.record(
        { type: "user", id: ownerId },
        {
          action: "share.invite",
          targetType: "space",
          targetId: spaceId,
          after: { email, role },
        },
        tx,
      );
      return rows;
    });

    // The email says only that a note was shared, and where to sign up or sign in
    const url = new URL("/app", this.deps.publicUrl).toString();
    await this.deps.outbox.send(
      await this.deps.templates.shareInvite(email, url, ownerName),
    );
    return row!;
  }

  /** The owner cancels an invite that hasn't been taken up. */
  async cancelInvite(
    ownerId: string,
    spaceId: string,
    inviteId: string,
  ): Promise<void> {
    await this.ownedSpace(ownerId, spaceId);
    const cancelled = await this.deps.db.primary
      .update(spaceInvite)
      .set({ cancelledAt: new Date() })
      .where(
        and(
          eq(spaceInvite.id, inviteId),
          eq(spaceInvite.spaceId, spaceId),
          isNull(spaceInvite.acceptedAt),
          isNull(spaceInvite.cancelledAt),
        ),
      )
      .returning({ id: spaceInvite.id });
    if (cancelled.length === 0)
      throw HttpError.notFound(
        "That invite was already taken up or cancelled.",
      );
  }

  /**
   * The owner's device wraps the space key for a member at the current epoch: someone just added,
   * one who set up keys after an invite, or a new role (which needs a new signed grant).
   */
  async grant(
    ownerId: string,
    deviceId: string,
    spaceId: string,
    input: GrantInput & { epoch: number },
  ): Promise<void> {
    const shared = await this.ownedSpace(ownerId, spaceId);
    if (input.epoch !== shared.epoch)
      throw HttpError.conflict(
        "This note's key changed at the same time. Sync and try again.",
        "epoch_conflict",
      );
    const db = this.deps.db.primary;
    const [member] = await db
      .select({ role: spaceMember.role })
      .from(spaceMember)
      .where(
        and(
          eq(spaceMember.spaceId, spaceId),
          eq(spaceMember.userId, input.userId),
        ),
      );
    if (!member) throw HttpError.notFound("They aren't in this note any more.");
    if (member.role !== input.role)
      throw HttpError.badRequest(
        "The key's role doesn't match theirs.",
        "bad_grant",
      );
    await this.assertSignedGrant(ownerId, deviceId, spaceId, input);
    await this.saveGrant(db, deviceId, spaceId, input);
    await this.deps.realtime.sharesChanged(input.userId);
  }

  /** Checks a grant is signed by the owner's current device for this space and epoch. */
  private async assertSignedGrant(
    ownerId: string,
    deviceId: string,
    spaceId: string,
    input: GrantInput & { epoch: number },
  ): Promise<void> {
    const actor = await this.deps.keys.currentDevice(ownerId, deviceId);
    await this.deps.keys.assertGrant(spaceId, input.epoch, input, actor);
  }

  /**
   * Checks the owner's statement that they added `email` with `role` to this space: signed by a
   * current device of the owner. Returns it, or throws a 400 saying what to do.
   */
  private async assertAdded(
    ownerId: string,
    spaceId: string,
    email: string,
    role: number,
    added: MemberStatement | undefined,
  ): Promise<MemberStatement> {
    if (!added)
      throw HttpError.badRequest(
        "Adding someone now needs your device to sign who you're adding. Update Cilica and try again.",
        "statement_required",
      );
    const signer = await this.deps.keys.findCurrentDevice(
      ownerId,
      added.deviceId,
    );
    const message = shareMemberMessage({
      spaceId,
      email,
      role,
      signerDeviceId: added.deviceId,
      signedAtMs: added.atMs,
    });
    if (
      !signer ||
      !(await verifyEd25519(signer.signPk, added.signature, message))
    )
      throw HttpError.badRequest(
        "Adding this person isn't signed by one of your devices for this note, email and role. Try adding them again.",
        "bad_statement",
      );
    return added;
  }

  /** Stores a checked grant, replacing any for the same person and epoch. */
  private async saveGrant(
    db: Db,
    deviceId: string,
    spaceId: string,
    input: GrantInput & { epoch: number },
  ): Promise<void> {
    await db
      .insert(spaceGrant)
      .values({
        spaceId,
        userId: input.userId,
        epoch: input.epoch,
        role: input.role,
        wrapped: input.wrapped,
        grantedBy: deviceId,
        signature: input.signature,
      })
      .onConflictDoUpdate({
        target: [spaceGrant.spaceId, spaceGrant.userId, spaceGrant.epoch],
        set: {
          role: input.role,
          wrapped: input.wrapped,
          grantedBy: deviceId,
          signature: input.signature,
        },
      });
  }

  /**
   * The owner changes someone's role. Someone who holds the key gets it again, signed for the same
   * or a higher role (lowering them takes a rotation, `rotate`, so their grant at this epoch keeps
   * the role they wrote under); someone still waiting for it gets a fresh statement for the new
   * role instead, and the key later through `pending`. Signatures are checked first, and the
   * role, statement and key change together. A role change that brings a key and no statement
   * drops the old statement, which named the old role.
   */
  async setRole(
    ownerId: string,
    deviceId: string,
    spaceId: string,
    input: RoleChange,
  ): Promise<void> {
    const shared = await this.ownedSpace(ownerId, spaceId);
    assertShareable(input.role);
    if (input.userId === shared.ownerId)
      throw HttpError.badRequest("Transfer ownership to change your own role.");
    const db = this.deps.db.primary;

    // Check what's signed before touching anything
    if (input.grant) {
      if (input.grant.epoch !== shared.epoch)
        throw HttpError.conflict(
          "This note's key changed at the same time. Sync and try again.",
          "epoch_conflict",
        );
      await this.assertSignedGrant(ownerId, deviceId, spaceId, input.grant);
    }
    if (input.added) {
      const [person] = await db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.id, input.userId));
      if (!person)
        throw HttpError.notFound("They aren't in this note any more.");
      await this.assertAdded(
        ownerId,
        spaceId,
        person.email,
        input.role,
        input.added,
      );
    }

    await db.transaction(async (tx) => {
      // Whether they hold the key now decides what the change must bring
      const [before] = await tx
        .select({
          role: spaceMember.role,
          hasKey: sql<boolean>`exists (select 1 from space_grant g where g.space_id = ${spaceId} and g.user_id = ${input.userId} and g.epoch = (select epoch from space where id = ${spaceId}))`,
        })
        .from(spaceMember)
        .where(
          and(
            eq(spaceMember.spaceId, spaceId),
            eq(spaceMember.userId, input.userId),
          ),
        )
        .for("update");
      if (!before)
        throw HttpError.notFound("They aren't in this note any more.");
      // Re-granting a lower role at the same epoch would replace the grant their writes at this
      // epoch verify under, so lowering a key holder goes through a rotation
      if (before.hasKey && input.role < before.role)
        throw HttpError.badRequest(
          "Lowering someone's role moves the note to a new key. Update Cilica and try again.",
          "lower_with_new_key",
        );
      if (before.hasKey && !input.grant)
        throw HttpError.badRequest(
          "They already have this note's key, so send it again for their new role.",
          "grant_required",
        );
      if (!before.hasKey && input.grant)
        throw HttpError.badRequest(
          "They're still waiting for this note's key. Change their role without it; your device sends the key once they can take it.",
          "waiting_for_key",
        );
      if (!before.hasKey && !input.added)
        throw HttpError.badRequest(
          "They're still waiting for this note's key, so sign that you're adding them with their new role. Update Cilica and try again.",
          "statement_required",
        );

      // The new role, with the statement that names it
      await tx
        .update(spaceMember)
        .set({
          role: input.role,
          ...(input.added || before.role !== input.role
            ? statementColumns(input.added ?? null)
            : {}),
        })
        .where(
          and(
            eq(spaceMember.spaceId, spaceId),
            eq(spaceMember.userId, input.userId),
          ),
        );
      await this.deps.audit.record(
        { type: "user", id: ownerId },
        {
          action: "share.role",
          targetType: "space",
          targetId: spaceId,
          before: { userId: input.userId, role: before.role },
          after: { role: input.role },
        },
        tx,
      );
      if (input.grant) await this.saveGrant(tx, deviceId, spaceId, input.grant);
    });
    await this.deps.realtime.sharesChanged(input.userId);
  }

  /**
   * Removes someone (the owner), or leaves (anyone else, for themselves). Their access ends at
   * once and the space is marked for a new key, which the owner's device makes: they get nothing
   * new, and their devices remove their copy when they next look at what's shared with them.
   */
  async removePerson(
    actorId: string,
    spaceId: string,
    userId: string,
  ): Promise<void> {
    const shared = await this.sharedSpace(spaceId);
    if (actorId !== shared.ownerId && actorId !== userId)
      throw HttpError.notFound();
    if (userId === shared.ownerId)
      throw HttpError.badRequest(
        "The owner can't leave. Transfer ownership first, or stop sharing.",
        "owner_leaving",
      );
    const db = this.deps.db.primary;
    await db.transaction(async (tx) => {
      const removed = await tx
        .delete(spaceMember)
        .where(
          and(eq(spaceMember.spaceId, spaceId), eq(spaceMember.userId, userId)),
        )
        .returning({ role: spaceMember.role });
      if (removed.length === 0)
        throw HttpError.notFound("They aren't in this note any more.");
      // The current key stops working for them on the server, and a new one is owed
      await tx
        .delete(spaceGrant)
        .where(
          and(
            eq(spaceGrant.spaceId, spaceId),
            eq(spaceGrant.userId, userId),
            eq(spaceGrant.epoch, shared.epoch),
          ),
        );
      await tx
        .update(space)
        .set({ rotationNeeded: true })
        .where(eq(space.id, spaceId));
      await this.deps.audit.record(
        { type: "user", id: actorId },
        {
          action: actorId === userId ? "share.leave" : "share.person_remove",
          targetType: "space",
          targetId: spaceId,
          before: { userId, role: removed[0]!.role },
        },
        tx,
      );
    });
    await this.deps.realtime.revoke({ spaceId, userId });
    await this.deps.realtime.sharesChanged(userId);
    await this.deps.realtime.sharesChanged(shared.ownerId);
  }

  /**
   * Takes someone out of every shared space they're in but don't own, all at once: their account
   * is being deleted, or they started over and their old keys are gone. As when a person is
   * removed, their grants go and each space is marked for a new key, since their devices may still
   * hold the current one. Runs in the caller's transaction; hand what it returns to
   * `afterLeavingAll` once that commits.
   */
  async leaveAll(userId: string, tx: Db): Promise<LeftSpace[]> {
    // The spaces someone else owns that they're in
    const left = await tx
      .select({ spaceId: space.id, ownerId: space.ownerId })
      .from(spaceMember)
      .innerJoin(space, eq(space.id, spaceMember.spaceId))
      .where(and(eq(spaceMember.userId, userId), ne(space.ownerId, userId)));
    if (left.length === 0) return [];

    // Out of each, with a new key owed
    const ids = left.map((row) => row.spaceId);
    await tx
      .delete(spaceMember)
      .where(
        and(eq(spaceMember.userId, userId), inArray(spaceMember.spaceId, ids)),
      );
    await tx
      .delete(spaceGrant)
      .where(
        and(eq(spaceGrant.userId, userId), inArray(spaceGrant.spaceId, ids)),
      );
    await tx
      .update(space)
      .set({ rotationNeeded: true })
      .where(inArray(space.id, ids));
    return left;
  }

  /** After `leaveAll` committed: their live access ends and each owner hears a new key is owed. */
  async afterLeavingAll(userId: string, left: LeftSpace[]): Promise<void> {
    for (const { spaceId } of left)
      await this.deps.realtime.revoke({ spaceId, userId });
    for (const ownerId of new Set(left.map((row) => row.ownerId)))
      await this.deps.realtime.sharesChanged(ownerId);
  }

  // ---------- Keys ---------- //

  /**
   * Moves a shared space to its next epoch, from the owner's device: a grant for each member who
   * keeps access (signed for their current role, or a lower one to lower them with the new key),
   * the previous key chained under the new one, and the link's key re-wrapped when a link is on.
   * Members left out wait for the key.
   */
  async rotate(
    ownerId: string,
    deviceId: string,
    spaceId: string,
    input: SharedRotationInput,
  ): Promise<void> {
    const shared = await this.ownedSpace(ownerId, spaceId);
    await this.rotateAs(ownerId, deviceId, shared, input, null);
  }

  /**
   * Hands the note to another member, as a rotation: they become owner (and pay for it from now
   * on), the previous owner an editor. Their plan must include sharing.
   */
  async transfer(
    ownerId: string,
    deviceId: string,
    spaceId: string,
    input: SharedRotationInput & { userId: string },
  ): Promise<void> {
    const shared = await this.ownedSpace(ownerId, spaceId);
    if (input.userId === ownerId)
      throw HttpError.badRequest("You already own this note.");
    const [member] = await this.deps.db.primary
      .select({ role: spaceMember.role })
      .from(spaceMember)
      .where(
        and(
          eq(spaceMember.spaceId, spaceId),
          eq(spaceMember.userId, input.userId),
        ),
      );
    if (!member) throw HttpError.notFound("They aren't in this note any more.");
    const { features } = await this.deps.entitlements.forUser(input.userId);
    if (!features.sharing)
      throw new HttpError(
        402,
        "not_included",
        "Their plan doesn't include sharing, so they can't own a shared note. Make someone else the owner, or keep it.",
      );
    await this.rotateAs(ownerId, deviceId, shared, input, input.userId);
  }

  /** The work of `rotate` and `transfer`. `newOwner` is set for a transfer. */
  private async rotateAs(
    ownerId: string,
    deviceId: string,
    shared: typeof space.$inferSelect,
    input: SharedRotationInput,
    newOwner: string | null,
  ): Promise<void> {
    const db = this.deps.db.primary;
    if (input.epoch !== shared.epoch + 1)
      throw HttpError.conflict(
        "This note's key changed at the same time. Sync and try again.",
        "epoch_conflict",
      );
    assertWrapped(input.wrappedPrevious);

    // Grants only for members, each for their role (with the transfer's swap), the owner included
    const members = await db
      .select({ userId: spaceMember.userId, role: spaceMember.role })
      .from(spaceMember)
      .where(eq(spaceMember.spaceId, shared.id));
    const roles = new Map(members.map((m) => [m.userId, m.role]));
    if (newOwner) {
      roles.set(newOwner, ROLE.owner);
      roles.set(ownerId, ROLE.editor);
    }
    const finalOwner = newOwner ?? ownerId;
    const actor = await this.deps.keys.currentDevice(ownerId, deviceId);
    const seen = new Set<string>();
    const lowered: Array<{ userId: string; from: number; role: number }> = [];
    for (const grant of input.grants) {
      const role = roles.get(grant.userId);
      // A plain rotation may lower someone (never the owner): their grants at earlier epochs keep
      // the role they wrote under, so what they wrote still verifies
      const lowers =
        !newOwner &&
        role !== undefined &&
        role !== ROLE.owner &&
        grant.role < role &&
        (SHAREABLE as readonly number[]).includes(grant.role);
      if (seen.has(grant.userId) || (role !== grant.role && !lowers))
        throw HttpError.badRequest(
          "A key in this change is for someone who isn't in the note, or with the wrong role.",
          "bad_grant",
        );
      seen.add(grant.userId);
      if (lowers)
        lowered.push({ userId: grant.userId, from: role, role: grant.role });
      await this.deps.keys.assertGrant(shared.id, input.epoch, grant, actor);
    }
    if (!seen.has(finalOwner) || !seen.has(ownerId))
      throw HttpError.badRequest(
        "The new key must include the owner.",
        "bad_grant",
      );

    // A link that's on gets the new key too
    const [link] = await db
      .select({ id: shareLink.id })
      .from(shareLink)
      .where(
        and(eq(shareLink.spaceId, shared.id), isNull(shareLink.disabledAt)),
      );
    if (link && !input.link)
      throw HttpError.badRequest(
        "The link needs the new key too.",
        "link_key_missing",
      );
    if (input.link) {
      if (!link) throw HttpError.badRequest("This note has no link on.");
      assertWrapped(input.link.wrap);
      assertWrapped(input.link.sealedSecret);
    }

    await db.transaction(async (tx) => {
      // Exactly one step forward, so two rotations can't race
      const [moved] = await tx
        .update(space)
        .set({ epoch: input.epoch, rotationNeeded: false, ownerId: finalOwner })
        .where(and(eq(space.id, shared.id), eq(space.epoch, shared.epoch)))
        .returning({ id: space.id });
      if (!moved)
        throw HttpError.conflict(
          "This note's key changed at the same time. Sync and try again.",
          "epoch_conflict",
        );
      await tx.insert(spaceGrant).values(
        input.grants.map((grant) => ({
          spaceId: shared.id,
          userId: grant.userId,
          epoch: input.epoch,
          role: grant.role,
          wrapped: grant.wrapped,
          grantedBy: deviceId,
          signature: grant.signature,
        })),
      );
      await tx.insert(spaceEpochChain).values({
        spaceId: shared.id,
        epoch: input.epoch,
        wrappedPrevious: input.wrappedPrevious,
      });

      // Lowered roles take effect with the new key; a statement names the old role, so it goes
      for (const change of lowered) {
        const [updated] = await tx
          .update(spaceMember)
          .set({ role: change.role, ...statementColumns(null) })
          .where(
            and(
              eq(spaceMember.spaceId, shared.id),
              eq(spaceMember.userId, change.userId),
              eq(spaceMember.role, change.from),
            ),
          )
          .returning({ userId: spaceMember.userId });
        if (!updated)
          throw HttpError.conflict(
            "Someone's role in this note changed at the same time. Sync and try again.",
            "role_conflict",
          );
      }
      if (link && input.link)
        await tx
          .update(shareLink)
          .set({
            wrap: input.link.wrap,
            wrapEpoch: input.epoch,
            sealedSecret: input.link.sealedSecret,
            secretEpoch: input.epoch,
          })
          .where(eq(shareLink.id, link.id));
      if (newOwner) {
        await tx
          .update(spaceMember)
          .set({ role: ROLE.owner })
          .where(
            and(
              eq(spaceMember.spaceId, shared.id),
              eq(spaceMember.userId, newOwner),
            ),
          );
        await tx
          .update(spaceMember)
          .set({ role: ROLE.editor })
          .where(
            and(
              eq(spaceMember.spaceId, shared.id),
              eq(spaceMember.userId, ownerId),
            ),
          );
      }
      await this.deps.audit.record(
        { type: "user", id: ownerId },
        newOwner
          ? {
              action: "share.transfer",
              targetType: "space",
              targetId: shared.id,
              before: { ownerId },
              after: { ownerId: newOwner, epoch: input.epoch },
            }
          : {
              action: "share.rotate",
              targetType: "space",
              targetId: shared.id,
              after: {
                epoch: input.epoch,
                members: input.grants.length,
                lowered: lowered.map(({ userId, role }) => ({ userId, role })),
              },
            },
        tx,
      );
    });
    for (const member of members)
      await this.deps.realtime.sharesChanged(member.userId);
  }

  /** After an account's keys rotated: the owners of its shared spaces have a new key to make. */
  async afterAccountRotation(userId: string): Promise<void> {
    const owners = await this.deps.db.primary
      .selectDistinct({ ownerId: space.ownerId })
      .from(spaceMember)
      .innerJoin(space, eq(space.id, spaceMember.spaceId))
      .where(eq(spaceMember.userId, userId));
    for (const row of owners)
      await this.deps.realtime.sharesChanged(row.ownerId);
  }

  /** The epoch chain of a shared space, for a member or a link session. */
  async chain(spaceId: string) {
    return this.deps.db.primary
      .select({
        epoch: spaceEpochChain.epoch,
        wrappedPrevious: spaceEpochChain.wrappedPrevious,
      })
      .from(spaceEpochChain)
      .where(eq(spaceEpochChain.spaceId, spaceId));
  }

  // ---------- Links ---------- //

  /**
   * Turns "Anyone with the link" on: the owner's device certifies the link's signing key for a
   * role, and leaves the space key wrapped by the link secret and the secret sealed for members.
   */
  async createLink(
    ownerId: string,
    deviceId: string,
    spaceId: string,
    input: LinkInput,
  ): Promise<void> {
    const shared = await this.ownedSpace(ownerId, spaceId);
    await this.assertOffered(ownerId, "linkSharing");
    assertShareable(input.role);
    if (input.epoch !== shared.epoch)
      throw HttpError.conflict(
        "This note's key changed at the same time. Sync and try again.",
        "epoch_conflict",
      );
    assertWrapped(input.wrap);
    assertWrapped(input.sealedSecret);
    const signPk = await this.checkLinkCertificate(
      ownerId,
      deviceId,
      spaceId,
      input.id,
      input.role,
      input.certificate,
    );

    await this.deps.db.primary.transaction(async (tx) => {
      const created = await tx
        .insert(shareLink)
        .values({
          id: input.id,
          spaceId,
          role: input.role,
          signPk,
          certificate: input.certificate,
          wrap: input.wrap,
          wrapEpoch: input.epoch,
          sealedSecret: input.sealedSecret,
          secretEpoch: input.epoch,
          createdBy: ownerId,
        })
        .onConflictDoNothing()
        .returning({ id: shareLink.id });
      if (created.length === 0)
        throw HttpError.conflict(
          "This note already has a link. Change who it's for instead.",
          "link_exists",
        );
      await tx
        .insert(shareLinkCertificate)
        .values({ linkId: input.id, certificate: input.certificate });
      await this.deps.audit.record(
        { type: "user", id: ownerId },
        {
          action: "link.create",
          targetType: "link",
          targetId: input.id,
          after: { spaceId, role: input.role },
        },
        tx,
      );
    });
    await this.deps.webhooks.emit("link.created", {
      linkId: input.id,
      spaceId,
      ownerId,
      role: input.role,
    });
  }

  /** Changes what the link lets people do, with a new certificate for the role. */
  async setLinkRole(
    ownerId: string,
    deviceId: string,
    spaceId: string,
    input: { role: number; certificate: Uint8Array },
  ): Promise<void> {
    await this.ownedSpace(ownerId, spaceId);
    assertShareable(input.role);
    const link = await this.activeLink(spaceId);
    if (!link) throw HttpError.notFound("This note has no link on.");
    await this.checkLinkCertificate(
      ownerId,
      deviceId,
      spaceId,
      link.id,
      input.role,
      input.certificate,
      link.signPk,
    );
    await this.deps.db.primary.transaction(async (tx) => {
      await tx
        .update(shareLink)
        .set({ role: input.role, certificate: input.certificate })
        .where(eq(shareLink.id, link.id));
      await tx
        .insert(shareLinkCertificate)
        .values({ linkId: link.id, certificate: input.certificate });
      await this.deps.audit.record(
        { type: "user", id: ownerId },
        {
          action: "link.role",
          targetType: "link",
          targetId: link.id,
          before: { role: link.role },
          after: { role: input.role },
        },
        tx,
      );
    });
  }

  /**
   * Turns the link off (its owner) or revokes it (moderation): every session through it ends at
   * once, and the space is marked for a new key, which the link won't get.
   */
  async disableLink(
    spaceId: string,
    reason: "owner" | "moderation",
    actor: Actor,
    linkId?: string,
  ): Promise<{ linkId: string }> {
    const db = this.deps.db.primary;
    const link = linkId
      ? (
          await db
            .select()
            .from(shareLink)
            .where(and(eq(shareLink.id, linkId), isNull(shareLink.disabledAt)))
        )[0]
      : await this.activeLink(spaceId);
    if (!link || link.spaceId !== spaceId)
      throw HttpError.notFound("That link is already off.");
    await db.transaction(async (tx) => {
      await tx
        .update(shareLink)
        .set({ disabledAt: new Date(), disabledReason: reason })
        .where(eq(shareLink.id, link.id));
      await tx
        .update(space)
        .set({ rotationNeeded: true })
        .where(eq(space.id, spaceId));
      await this.deps.audit.record(
        actor,
        {
          action: reason === "owner" ? "link.disable" : "link.revoke",
          targetType: "link",
          targetId: link.id,
          after: { spaceId },
        },
        tx,
      );
    });
    await this.deps.realtime.revoke({ linkId: link.id });
    const [owner] = await db
      .select({ ownerId: space.ownerId })
      .from(space)
      .where(eq(space.id, spaceId));
    if (owner) await this.deps.realtime.sharesChanged(owner.ownerId);
    await this.deps.webhooks.emit(
      reason === "owner" ? "link.disabled" : "link.revoked",
      { linkId: link.id, spaceId },
    );
    return { linkId: link.id };
  }

  /** The link that's on in a space, if any. */
  async activeLink(spaceId: string) {
    const [link] = await this.deps.db.primary
      .select()
      .from(shareLink)
      .where(and(eq(shareLink.spaceId, spaceId), isNull(shareLink.disabledAt)));
    return link;
  }

  /** Checks a link certificate from the owner's device and returns the link's signing key. */
  private async checkLinkCertificate(
    ownerId: string,
    deviceId: string,
    spaceId: string,
    linkId: string,
    role: number,
    certificate: Uint8Array,
    expectedSignPk?: Uint8Array,
  ): Promise<Uint8Array> {
    const actor = await this.deps.keys.currentDevice(ownerId, deviceId);
    const fields = await verifyLinkCertificate(certificate, actor.signPk);
    if (
      !fields ||
      fields.spaceId !== spaceId ||
      fields.linkId !== linkId.toLowerCase() ||
      fields.role !== role ||
      fields.granterDeviceId !== deviceId.toLowerCase() ||
      (expectedSignPk &&
        Buffer.compare(
          Buffer.from(fields.signPk),
          Buffer.from(expectedSignPk),
        ) !== 0)
    )
      throw HttpError.badRequest(
        "The link's certificate isn't signed by this device.",
        "bad_certificate",
      );
    return fields.signPk;
  }

  // ---------- Invites ---------- //

  /** Turns open invites to this person's verified email into memberships, once they have keys. */
  async claimInvitesFor(userId: string): Promise<void> {
    const db = this.deps.db.primary;
    const [me] = await db
      .select({
        email: user.email,
        verified: user.emailVerified,
        keys: accountKey.userId,
      })
      .from(user)
      .leftJoin(accountKey, eq(accountKey.userId, user.id))
      .where(eq(user.id, userId));
    if (!me?.verified || !me.keys) return;
    const invites = await db
      .select()
      .from(spaceInvite)
      .where(and(eq(spaceInvite.email, me.email.toLowerCase()), openInvite()));
    await this.accept(invites, userId);
  }

  /** Turns open invites in this owner's spaces into memberships for accounts that now have keys. */
  private async claimInvitesOf(ownerId: string): Promise<void> {
    const db = this.deps.db.primary;
    const rows = await db
      .select({ invite: spaceInvite, userId: user.id })
      .from(spaceInvite)
      .innerJoin(space, eq(space.id, spaceInvite.spaceId))
      .innerJoin(
        user,
        and(
          sql`lower(${user.email}) = ${spaceInvite.email}`,
          eq(user.emailVerified, true),
        ),
      )
      .innerJoin(accountKey, eq(accountKey.userId, user.id))
      .where(and(eq(space.ownerId, ownerId), openInvite()));
    for (const row of rows) await this.accept([row.invite], row.userId);
  }

  /**
   * Makes `userId` a member of each invite's space, and closes the invites. A note that's full is
   * skipped, and its invite stays open.
   */
  private async accept(
    invites: Array<typeof spaceInvite.$inferSelect>,
    userId: string,
  ): Promise<void> {
    for (const invite of invites) {
      const joined = await this.deps.db.primary.transaction(async (tx) => {
        // A full note leaves the invite open until someone leaves
        if (!(await this.hasRoom(invite.spaceId, tx))) return false;
        await tx
          .insert(spaceMember)
          .values({
            spaceId: invite.spaceId,
            userId,
            role: invite.role,
            addedBy: invite.invitedBy,
            ...statementColumns(statementOf(invite)),
          })
          .onConflictDoNothing();
        await tx
          .update(spaceInvite)
          .set({ acceptedBy: userId, acceptedAt: new Date() })
          .where(eq(spaceInvite.id, invite.id));
        return true;
      });
      if (joined) await this.deps.realtime.sharesChanged(invite.invitedBy);
    }
  }

  /** Closes invites that passed their date. Run by a scheduled job. */
  async sweepInvites(): Promise<number> {
    const rows = await this.deps.db.primary
      .update(spaceInvite)
      .set({ cancelledAt: new Date() })
      .where(
        and(
          isNull(spaceInvite.acceptedAt),
          isNull(spaceInvite.cancelledAt),
          lt(spaceInvite.expiresAt, new Date()),
        ),
      )
      .returning({ id: spaceInvite.id });
    return rows.length;
  }

  // ---------- Helpers ---------- //

  /** A shared space, or 404. */
  async sharedSpace(spaceId: string) {
    const [row] = await this.deps.db.primary
      .select()
      .from(space)
      .where(and(eq(space.id, spaceId), eq(space.kind, "shared")));
    if (!row) throw HttpError.notFound();
    return row;
  }

  /** A shared space the person owns, or 404 (for everyone else it might as well not exist). */
  private async ownedSpace(ownerId: string, spaceId: string) {
    const row = await this.sharedSpace(spaceId);
    if (row.ownerId !== ownerId) throw HttpError.notFound();
    return row;
  }

  /** The members of a space. */
  private async memberIds(spaceId: string): Promise<string[]> {
    const rows = await this.deps.db.primary
      .select({ userId: spaceMember.userId })
      .from(spaceMember)
      .where(eq(spaceMember.spaceId, spaceId));
    return rows.map((row) => row.userId);
  }

  /**
   * Whether a note has room for one more person. Inside a transaction it locks the space row, so
   * people added at the same time are counted one after another.
   */
  private async hasRoom(
    spaceId: string,
    db: Db = this.deps.db.primary,
  ): Promise<boolean> {
    await db
      .select({ id: space.id })
      .from(space)
      .where(eq(space.id, spaceId))
      .for("update");
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(spaceMember)
      .where(eq(spaceMember.spaceId, spaceId));
    return (row?.count ?? 0) < MAX_MEMBERS;
  }

  /** Refuses a new person once a note has as many as it can. */
  private async assertRoom(
    spaceId: string,
    db: Db = this.deps.db.primary,
  ): Promise<void> {
    if (!(await this.hasRoom(spaceId, db)))
      throw HttpError.conflict(
        `A note can be shared with up to ${MAX_MEMBERS} people.`,
        "too_many_people",
      );
  }

  /** Counts one request against a rate, refusing with `retry-after` beyond it. */
  private async limit(
    key: string,
    max: number,
    windowMs: number,
  ): Promise<void> {
    const rate = await this.deps.limiter.hit(key, max, windowMs);
    if (!rate.allowed)
      throw HttpError.tooManyRequests(rate.retryAfterMs / 1000);
  }
}

// ---------- Free helpers ---------- //

/** An invite that is still open. */
function openInvite() {
  return and(
    isNull(spaceInvite.acceptedAt),
    isNull(spaceInvite.cancelledAt),
    gt(spaceInvite.expiresAt, new Date()),
  );
}

/** A statement as the columns that keep it, all null for none. */
function statementColumns(added: MemberStatement | null) {
  return {
    addedDevice: added?.deviceId ?? null,
    addedAtMs: added?.atMs ?? null,
    addedSignature: added?.signature ?? null,
  };
}

/** The statement kept in a membership or invite, or `null` when it has none. */
function statementOf(row: {
  addedDevice: string | null;
  addedAtMs: number | null;
  addedSignature: Uint8Array | null;
}): MemberStatement | null {
  if (!row.addedDevice || row.addedAtMs === null || !row.addedSignature)
    return null;
  return {
    deviceId: row.addedDevice,
    atMs: row.addedAtMs,
    signature: row.addedSignature,
  };
}

/** People and links can be viewers or editors; ownership is only transferred. */
function assertShareable(role: number): void {
  if (!(SHAREABLE as readonly number[]).includes(role))
    throw HttpError.badRequest("Choose can view or can edit.");
}
