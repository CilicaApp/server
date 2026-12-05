import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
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
import { passkey, user } from "./auth.ts";
import { createdAt, id } from "./system.ts";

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
  /** Counts the rotations so far (crypto.md §15); 0 for the keys published at set-up. */
  generation: integer().notNull().default(0),
  /**
   * A passkey that unlocked the account was removed where the keys couldn't be rotated (the web
   * editor). The next desktop device online rotates, which clears it (crypto.md §11).
   */
  rotationPending: boolean().notNull().default(false),
  createdAt: createdAt(),
});

/**
 * The signed statements that moved an account to new keys (crypto.md §15), one per generation
 * after the first. Devices and contacts that pinned older keys follow them forward.
 */
export const accountRotation = pgTable(
  "account_rotation",
  {
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    generation: integer().notNull(),
    statement: bytes().notNull(),
    /** The keys it moved from, `sign_pk || enc_pk`, so older certificates can still be checked. */
    previous: bytes().notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.generation] })],
);

/**
 * New account keys sealed to one of the account's devices after a rotation (crypto.md §2 v2),
 * until that device collects them. Only the device can open them.
 */
export const accountKeyHandoff = pgTable(
  "account_key_handoff",
  {
    deviceId: uuid()
      .notNull()
      .references(() => device.id, { onDelete: "cascade" }),
    generation: integer().notNull(),
    sealed: bytes().notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.deviceId, table.generation] })],
);

/**
 * The account keys wrapped by the person's recovery secret (crypto.md §3). The server can't open
 * it; it hands it back to a signed-in device that has the recovery key.
 */
export const recoveryWrap = pgTable("recovery_wrap", {
  userId: text()
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  wrapped: bytes().notNull(),
  /** 1: the account keys under the recovery secret (§3); 2: the bundle sealed to its key (§3 v2). */
  version: smallint().notNull().default(1),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * When an account last started over (deleted its encrypted notes and keys, `KeyReset`). Kept
 * after new keys are made, so a device that pinned the old keys can tell a start-over from keys
 * that changed underneath it, however long it was away.
 */
export const keyStartOver = pgTable("key_start_over", {
  userId: text()
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  at: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// ---------- Passkey unlock ---------- //

/**
 * One of the account's passkeys (Better Auth's, which also sign in) that can unlock the account
 * (crypto.md §11): the passkey key certified by the account signing key, and the account bundle
 * sealed to it. The server can open neither; it checks the certificate and hands the wrap back to
 * the signed-in account. Removing the passkey removes this too.
 */
export const passkeyUnlock = pgTable(
  "passkey_unlock",
  {
    passkeyId: text()
      .primaryKey()
      .references(() => passkey.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The X25519 passkey key the certificate names. */
    publicKey: bytes().notNull(),
    /** 152 bytes, signed by the account signing key of `generation`. */
    certificate: bytes().notNull(),
    /** The account bundle HPKE-sealed to `publicKey`. */
    wrap: bytes().notNull(),
    /** The account key generation the certificate and wrap belong to. */
    generation: integer().notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp({ withTimezone: true }),
  },
  (table) => [index().on(table.userId)],
);

/**
 * Password unlock (crypto.md §20): the account bundle sealed to an X25519 key derived from the
 * export key of the person's OPAQUE password, with a certificate signed by the account signing key.
 * Only someone who knows the password can derive that key; the server never sees the password or
 * the key. With it, the password's endorsement of the account's keys, which shows a new device the
 * keys it opens are ones someone who knows the password vouched for. At most one per account.
 * Resetting the password deletes it.
 */
export const passwordUnlock = pgTable("password_unlock", {
  userId: text()
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** The X25519 password key the certificate names. */
  publicKey: bytes().notNull(),
  /** 120 bytes, signed by the account signing key of `generation`. */
  certificate: bytes().notNull(),
  /** The account bundle HPKE-sealed to `publicKey`. */
  wrap: bytes().notNull(),
  /** The account key generation the certificate and wrap belong to. */
  generation: integer().notNull(),
  /**
   * The password's endorsement of the account's keys (crypto.md §20): the generation it signs and
   * the 64-byte signature, which only the password's export key can make and the server can't
   * check. Both null for one set up before endorsements. A rotation leaves them as they are.
   */
  endorsementGeneration: integer(),
  endorsementSignature: bytes(),
  createdAt: createdAt(),
  lastUsedAt: timestamp({ withTimezone: true }),
});

/**
 * A key relay (crypto.md §18): an account bundle passed between the desktop app and a browser on
 * the same person's computer, encrypted under a secret that never reaches the server. It lives
 * for ten minutes.
 */
export const keyRelay = pgTable(
  "key_relay",
  {
    id: id(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** `nonce || ciphertext`, or `null` until the other side fills it. */
    sealed: bytes(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [index().on(table.userId), index().on(table.expiresAt)],
);

// ---------- Devices ---------- //

/**
 * A device holding the account's keys. Its certificate is signed by the account signing key
 * (crypto.md §1) and checked by the server on registration and by every client that relies on it.
 *
 * `sessionId` ties the device to the session that registered it, so a request claiming to come
 * from a device must use that device's own session. Revoking a device ends that session, and
 * keeps the removing device's signed statement (crypto.md §21) beside it, so clients believe the
 * removal only because a device of the account signed it.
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
    /** The account key generation whose signing key signed the certificate. */
    generation: integer().notNull().default(0),
    sessionId: text(),
    createdAt: createdAt(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp({ withTimezone: true }),
    /** The device that removed this one, the time it signed and its signature (crypto.md §21). */
    removedBy: uuid(),
    removedAtMs: bigint({ mode: "number" }),
    removalSignature: bytes(),
  },
  (table) => [index().on(table.userId), uniqueIndex().on(table.sessionId)],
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
    /**
     * A shared space whose key someone may still hold who shouldn't get new content: a member
     * left or was removed, a link was turned off, or a member's account keys rotated. The owner's
     * next device online moves it to a new epoch.
     */
    rotationNeeded: boolean().notNull().default(false),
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
