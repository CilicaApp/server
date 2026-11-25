import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { bytes, space } from "./keys.ts";
import { createdAt } from "./system.ts";

/**
 * Per-space change counter and storage used. Every push moves `change` forward, and each record
 * and document written gets its own change number, so a device's cursor never misses anything.
 * Kept apart from `space` so the hot counter row doesn't lock key changes.
 */
export const spaceSync = pgTable("space_sync", {
  spaceId: uuid()
    .primaryKey()
    .references(() => space.id, { onDelete: "cascade" }),
  change: bigint({ mode: "number" }).notNull().default(0),
  /** Ciphertext bytes stored for this space: records, document logs, snapshots and blobs. */
  bytes: bigint({ mode: "number" }).notNull().default(0),
});

/**
 * The newest version of each encrypted record. Writes are compare-and-set on `change`, so a device
 * that wrote from an old copy gets the current one back to merge. Partitioned by space in the
 * migration, so it can grow large and still be maintained piece by piece.
 */
export const syncRecord = pgTable(
  "sync_record",
  {
    spaceId: uuid().notNull(),
    id: uuid().notNull(),
    change: bigint({ mode: "number" }).notNull(),
    envelope: bytes().notNull(),
    tombstone: boolean().notNull().default(false),
    authorDevice: uuid().notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.id] }),
    index().on(table.spaceId, table.change),
  ],
);

/**
 * One note body's encrypted CRDT document: its newest update, its snapshot and where the snapshot
 * lives. Small snapshots are kept inline; large ones go to blob storage (`snapshotBlob`).
 */
export const syncDoc = pgTable(
  "sync_doc",
  {
    id: uuid().primaryKey(),
    spaceId: uuid()
      .notNull()
      .references(() => space.id, { onDelete: "cascade" }),
    seq: bigint({ mode: "number" }).notNull().default(0),
    snapshotSeq: bigint({ mode: "number" }).notNull().default(0),
    snapshot: bytes(),
    snapshotBlob: text(),
    snapshotBytes: integer().notNull().default(0),
    /** Bytes of updates still in the log; compaction resets it. */
    logBytes: bigint({ mode: "number" }).notNull().default(0),
    change: bigint({ mode: "number" }).notNull(),
    deleted: boolean().notNull().default(false),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.spaceId, table.change)],
);

/**
 * The append-only log of encrypted updates for each document, numbered by the server. Compaction
 * removes entries a snapshot covers. Partitioned by space in the migration.
 */
export const syncDocUpdate = pgTable(
  "sync_doc_update",
  {
    spaceId: uuid().notNull(),
    docId: uuid().notNull(),
    seq: bigint({ mode: "number" }).notNull(),
    envelope: bytes().notNull(),
    authorDevice: uuid().notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.spaceId, table.docId, table.seq] })],
);

/**
 * An encrypted blob (attachment, image, recording). Bytes live in blob storage; this row tracks
 * ownership and size. `pending` until the upload is confirmed and its real size checked.
 */
export const syncBlob = pgTable(
  "sync_blob",
  {
    id: uuid().primaryKey(),
    spaceId: uuid()
      .notNull()
      .references(() => space.id, { onDelete: "cascade" }),
    size: bigint({ mode: "number" }).notNull(),
    status: text({ enum: ["pending", "stored"] })
      .notNull()
      .default("pending"),
    authorDevice: uuid().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index().on(table.spaceId),
    index().on(table.status, table.createdAt),
  ],
);
