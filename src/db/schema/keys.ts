import { sql } from "drizzle-orm";
import {
  bigint,
  customType,
  index,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth.ts";
import { createdAt } from "./system.ts";

/** Raw bytes. Keys, signatures and ciphertext are stored as `bytea`, never as text. */
export const bytes = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

// ---------- Key directory ---------- //

/**
 * An account's public identity keys (plan §6), published by its first device. The private halves
 * never reach the server. Clients pin these the first time they see them and warn if they change.
 */
export const accountKey = pgTable("account_key", {
  userId: text()
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  signPk: bytes().notNull(),
  encPk: bytes().notNull(),
  createdAt: createdAt(),
});

/**
 * The account keys wrapped by the person's recovery secret (crypto.md §3). The server can't open
 * it; it hands it back to a signed-in device that has the recovery key.
 */
export const recoveryWrap = pgTable("recovery_wrap", {
  userId: text()
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  wrapped: bytes().notNull(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// ---------- Devices ---------- //

/**
 * A device holding the account's keys. Its certificate is signed by the account signing key
 * (crypto.md §1) and checked by the server on registration and by every client that relies on it.
 *
 * `sessionId` ties the device to the session that registered it, so a request claiming to come
 * from a device must use that device's own session. Revoking a device ends that session.
 */
export const device = pgTable(
  "device",
  {
    id: uuid().primaryKey(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text().notNull(),
    platform: text().notNull(),
    signPk: bytes().notNull(),
    encPk: bytes().notNull(),
    certificate: bytes().notNull(),
    /** The creation time signed into the certificate, in milliseconds. */
    certifiedAtMs: bigint({ mode: "number" }).notNull(),
    sessionId: text(),
    createdAt: createdAt(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [index().on(table.userId), uniqueIndex().on(table.sessionId)],
);

/**
 * A new device asking to join an account (plan §6, "Adding a device"). An existing device approves
 * it by sending the account keys sealed to the new device (crypto.md §2) and a certificate for it.
 * The server only relays; it can open neither.
 */
export const deviceApproval = pgTable(
  "device_approval",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    deviceId: uuid().notNull(),
    name: text().notNull(),
    platform: text().notNull(),
    signPk: bytes().notNull(),
    encPk: bytes().notNull(),
    /** The session of the new device, which will become the device's session once approved. */
    sessionId: text().notNull(),
    status: text({ enum: ["pending", "approved", "denied"] })
      .notNull()
      .default("pending"),
    sealedAccountKeys: bytes(),
    certificate: bytes(),
    certifiedAtMs: bigint({ mode: "number" }),
    approvedBy: uuid(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [index().on(table.userId, table.status)],
);

// ---------- Spaces ---------- //

/**
 * A set of content shared by the same people, with one symmetric key per epoch (plan §6). Each
 * person has one personal space; each shared note becomes its own space (phase 8).
 */
export const space = pgTable(
  "space",
  {
    id: uuid().primaryKey(),
    kind: text({ enum: ["personal", "shared"] }).notNull(),
    ownerId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    epoch: integer().notNull().default(0),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("space_one_personal")
      .on(table.ownerId)
      .where(sql`kind = 'personal'`),
  ],
);

/**
 * A member's copy of a space key at one epoch, sealed to their account key and signed by the
 * granting device (crypto.md §4). Roles: 1 viewer, 2 editor, 3 owner.
 */
export const spaceGrant = pgTable(
  "space_grant",
  {
    spaceId: uuid()
      .notNull()
      .references(() => space.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    epoch: integer().notNull(),
    role: smallint().notNull(),
    wrapped: bytes().notNull(),
    grantedBy: uuid().notNull(),
    signature: bytes().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex().on(table.spaceId, table.userId, table.epoch),
    index().on(table.userId),
  ],
);

/**
 * The previous epoch's key encrypted under the next one (crypto.md §5), so the newest key opens
 * the whole history.
 */
export const spaceEpochChain = pgTable(
  "space_epoch_chain",
  {
    spaceId: uuid()
      .notNull()
      .references(() => space.id, { onDelete: "cascade" }),
    /** The epoch whose key encrypts the previous one. */
    epoch: integer().notNull(),
    wrappedPrevious: bytes().notNull(),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex().on(table.spaceId, table.epoch)],
);
