import { sql } from "drizzle-orm";
import {
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth.ts";
import { bytes, space } from "./keys.ts";
import { createdAt } from "./system.ts";

// ---------- Members ---------- //

/**
 * Who belongs to a shared space and with which role (plan §9): 1 viewer, 2 editor, 3 owner. The
 * server's ACL reads roles from here; clients check the same roles in the signed grants
 * (crypto.md §4). A member without a grant at the space's current epoch is waiting for the
 * owner's device to wrap the key for them.
 */
export const spaceMember = pgTable(
  "space_member",
  {
    spaceId: uuid()
      .notNull()
      .references(() => space.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: smallint().notNull(),
    addedBy: text(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.userId] }),
    index().on(table.userId),
  ],
);

/**
 * Someone the owner added by email who has no account with keys yet. The email says only that a
 * note was shared; it carries no key. Once an account with that verified email has keys, the
 * invite becomes a membership and the owner's next device online wraps the key for it.
 */
export const spaceInvite = pgTable(
  "space_invite",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    spaceId: uuid()
      .notNull()
      .references(() => space.id, { onDelete: "cascade" }),
    /** Lowercased. */
    email: text().notNull(),
    role: smallint().notNull(),
    invitedBy: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    acceptedBy: text().references(() => user.id, { onDelete: "set null" }),
    acceptedAt: timestamp({ withTimezone: true }),
    cancelledAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("space_invite_open")
      .on(table.spaceId, table.email)
      .where(sql`accepted_at IS NULL AND cancelled_at IS NULL`),
    index().on(table.email),
  ],
);

// ---------- Links ---------- //

/**
 * "Anyone with the link" for a shared space (crypto.md §6, §16). The link secret lives only in
 * the URL fragment; the server keeps the space key wrapped by it, the owner's certificate for the
 * link's signing key (which it checks session proofs against), and the secret sealed under the
 * space key for members. At most one link is on per space.
 */
export const shareLink = pgTable(
  "share_link",
  {
    id: uuid().primaryKey(),
    spaceId: uuid()
      .notNull()
      .references(() => space.id, { onDelete: "cascade" }),
    role: smallint().notNull(),
    signPk: bytes().notNull(),
    certificate: bytes().notNull(),
    wrap: bytes().notNull(),
    wrapEpoch: integer().notNull(),
    sealedSecret: bytes().notNull(),
    secretEpoch: integer().notNull(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    disabledAt: timestamp({ withTimezone: true }),
    /** `owner` when its owner turned it off, `moderation` when an admin revoked it. */
    disabledReason: text({ enum: ["owner", "moderation"] }),
  },
  (table) => [
    uniqueIndex("share_link_one_on")
      .on(table.spaceId)
      .where(sql`disabled_at IS NULL`),
  ],
);

/**
 * Every certificate a link has had, so what its guests wrote under an earlier role still
 * verifies after the owner changes the role.
 */
export const shareLinkCertificate = pgTable(
  "share_link_certificate",
  {
    linkId: uuid()
      .notNull()
      .references(() => shareLink.id, { onDelete: "cascade" }),
    certificate: bytes().notNull(),
    createdAt: createdAt(),
  },
  (table) => [index().on(table.linkId)],
);

/**
 * Someone editing through a link, with no account: a signing key vouched for by the link
 * (crypto.md §16). Its id is the author id in every envelope it writes.
 */
export const linkGuest = pgTable(
  "link_guest",
  {
    id: uuid().primaryKey(),
    linkId: uuid()
      .notNull()
      .references(() => shareLink.id, { onDelete: "cascade" }),
    spaceId: uuid()
      .notNull()
      .references(() => space.id, { onDelete: "cascade" }),
    signPk: bytes().notNull(),
    certificate: bytes().notNull(),
    createdAt: createdAt(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.spaceId)],
);

// ---------- Reports ---------- //

/**
 * A report about a shared link (plan §16, Abuse). Content is encrypted, so moderators see only
 * metadata, unless the reporter chose to send the link's key: then it's sealed at rest and an
 * admin can open the link the way anyone with it could.
 */
export const linkReport = pgTable(
  "link_report",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    linkId: uuid()
      .notNull()
      .references(() => shareLink.id, { onDelete: "cascade" }),
    spaceId: uuid().notNull(),
    reason: text({
      enum: ["spam", "harassment", "illegal", "malware", "other"],
    }).notNull(),
    /** What the reporter wrote, sealed with the server's secret box. */
    details: text(),
    /** The link secret, sealed, when the reporter agreed to send it. */
    sealedSecret: text(),
    reporterId: text().references(() => user.id, { onDelete: "set null" }),
    status: text({ enum: ["open", "dismissed", "revoked"] })
      .notNull()
      .default("open"),
    resolvedBy: text(),
    resolvedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [index().on(table.status, table.createdAt)],
);
