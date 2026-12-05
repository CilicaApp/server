import { and, asc, eq, gt, lte, ne, or, sql } from "drizzle-orm";
import { checkEnvelope, KIND } from "../crypto/envelope.ts";
import { ROLE } from "../crypto/signatures.ts";
import type { Database } from "../db/database.ts";
import {
  space,
  spaceGrant,
  spaceMember,
  spaceSync,
  syncBlob,
  syncDoc,
  syncDocUpdate,
  syncRecord,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { JobQueue } from "../jobs/queue.ts";
import type { Entitlements } from "../plans/entitlements.ts";
import {
  type BlobStore,
  type BlobTicket,
  TICKET_SECONDS,
} from "../storage/blob-store.ts";
import {
  assertReachesPersonal,
  type WebEditorScope,
} from "../web-editor/access.ts";

// ---------- Limits ---------- //

/** Largest single record envelope. Records are small structured data. */
const MAX_RECORD_BYTES = 256 * 1024;

/** Largest single document update. Typing produces tiny updates; pastes and imports can be big. */
const MAX_UPDATE_BYTES = 1024 * 1024;

/** Largest number of writes in one push. */
const MAX_PUSH_ITEMS = 500;

/** Snapshots larger than this go to blob storage instead of the database row. */
const INLINE_SNAPSHOT_BYTES = 256 * 1024;

/** Largest snapshot accepted. */
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

/** Largest blob accepted (matches the capabilities document). */
const MAX_BLOB_BYTES = 512 * 1024 * 1024;

/** Most updates returned by one document read. */
const DOC_PAGE = 1000;

// ---------- Jobs ---------- //

/** Checks an upload's stored size once its link has expired, for stores that can't cap uploads. */
export const BLOB_CHECK_QUEUE = "sync.checkBlob";

/** How long after an upload link expires its check runs, to allow for clock skew. */
const BLOB_CHECK_GRACE_MS = 60 * 1000;

/**
 * How long an unconfirmed upload holds its room before it is swept (hourly, so up to an hour
 * more). Six hours carries the largest blob, 512 MiB, over a 200 kbit/s uplink; the app's
 * recordings (16 kHz Opus, about 11 MB an hour) and images take minutes even on poor connections.
 * The app uploads one file at a time and asks for each link just before sending it.
 */
export const PENDING_UPLOAD_MS = 6 * 60 * 60 * 1000;

// ---------- Types ---------- //

/**
 * Who is asking: an account and the registered device the request came from, or someone using a
 * shared link (no account): `deviceId` is then their guest id, or a random id when they only view.
 */
export interface SyncActor {
  userId: string | null;
  deviceId: string;
  /** For a browser, how much of the web editor its plan opens; unset for every other actor. */
  webScope?: WebEditorScope;
  link?: LinkActor;
}

/** A link session's access, checked to be on when the request arrived. */
export interface LinkActor {
  id: string;
  spaceId: string;
  role: number;
  /** Has a guest key the link vouched for, so it may write. */
  guest: boolean;
}

/** One record write in a push. */
export interface RecordWriteInput {
  id: string;
  baseChange: number;
  envelope: Uint8Array;
  tombstone: boolean;
}

/** Outcome of one record write: accepted at a change, or refused with the current version. */
export type RecordWriteResult =
  | { id: string; change: number }
  | {
      id: string;
      current: { change: number; envelope: Uint8Array; tombstone: boolean };
    };

/** Updates appended to one document. */
export interface DocAppendInput {
  docId: string;
  envelopes: Uint8Array[];
}

/** Sequence numbers given to an append. */
export interface DocAppendResult {
  docId: string;
  firstSeq: number;
  lastSeq: number;
}

/** Called after a push commits, so realtime can tell other devices. */
export type SyncListener = (event: {
  spaceId: string;
  change: number;
  docs: Array<{
    docId: string;
    updates: Array<{ seq: number; envelope: Uint8Array }>;
  }>;
}) => void;

/** What a `BLOB_CHECK_QUEUE` job checks: a blob, and the space its bytes sit under. */
export interface BlobCheck {
  blobId: string;
  /** Missing from jobs queued before it was added. */
  spaceId?: string;
}

/** A space as the sync layer needs it. */
export interface SpaceAccess {
  spaceId: string;
  ownerId: string;
  epoch: number;
  role: number;
  kind: "personal" | "shared";
}

// ---------- Sync ---------- //

/**
 * Stores and serves encrypted sync data (plan §8): records with compare-and-set writes,
 * append-only document logs with snapshots, and blobs. The server never opens any of it.
 *
 * Every request is checked against the space's membership and role, and every envelope's header
 * must match the space, item and device it arrives with. Writing needs the space owner's plan to
 * include sync; reading never does, so a lapsed account can still download its data.
 */
export class Sync {
  private readonly listeners: SyncListener[] = [];

  constructor(
    private readonly db: Database,
    private readonly entitlements: Entitlements,
    private readonly blobs: BlobStore,
    private readonly queue: JobQueue,
  ) {}

  /** Registers a listener for committed pushes. */
  onPush(listener: SyncListener): void {
    this.listeners.push(listener);
  }

  // ---------- Push ---------- //

  /**
   * Writes records and appends document updates in one transaction. Each item gets its own change
   * number from the space's counter, so a device's cursor never skips anything.
   */
  async push(
    actor: SyncActor,
    spaceId: string,
    records: RecordWriteInput[],
    docs: DocAppendInput[],
  ) {
    // Check the request before touching the database
    if (records.length + docs.length === 0)
      throw HttpError.badRequest("Nothing to push.");
    if (records.length + docs.length > MAX_PUSH_ITEMS)
      throw HttpError.badRequest(
        `Push at most ${MAX_PUSH_ITEMS} items at a time.`,
      );
    const access = await this.access(actor, spaceId, ROLE.editor);
    await this.assertCanWrite(access);
    for (const record of records) {
      if (record.envelope.byteLength > MAX_RECORD_BYTES)
        throw HttpError.badRequest("A record is too large.");
      this.assertEnvelope(
        record.envelope,
        KIND.record,
        access,
        record.id,
        actor.deviceId,
      );
    }
    for (const doc of docs) {
      if (doc.envelopes.length === 0)
        throw HttpError.badRequest("An append has no updates.");
      for (const envelope of doc.envelopes) {
        if (envelope.byteLength > MAX_UPDATE_BYTES)
          throw HttpError.badRequest("A note update is too large.");
        this.assertEnvelope(
          envelope,
          KIND.docUpdate,
          access,
          doc.docId,
          actor.deviceId,
        );
      }
    }

    const result = await this.db.primary.transaction(async (tx) => {
      // Reserve change numbers for every item; this row lock orders pushes to the space
      const items = records.length + docs.length;
      const [counter] = await tx
        .insert(spaceSync)
        .values({ spaceId, change: items })
        .onConflictDoUpdate({
          target: spaceSync.spaceId,
          set: { change: sql`${spaceSync.change} + ${items}` },
        })
        .returning({ change: spaceSync.change });
      let next = counter!.change - items + 1;
      let addedBytes = 0;

      // Records: compare-and-set against the version the device last saw
      const recordResults: RecordWriteResult[] = [];
      for (const record of records) {
        const [existing] = await tx
          .select({
            change: syncRecord.change,
            envelope: syncRecord.envelope,
            tombstone: syncRecord.tombstone,
          })
          .from(syncRecord)
          .where(
            and(eq(syncRecord.spaceId, spaceId), eq(syncRecord.id, record.id)),
          )
          .for("update");
        if ((existing?.change ?? 0) !== record.baseChange) {
          // Change 0 with no envelope means the record doesn't exist on the server
          recordResults.push({
            id: record.id,
            current: existing ?? {
              change: 0,
              envelope: new Uint8Array(),
              tombstone: true,
            },
          });
          next++;
          continue;
        }
        const change = next++;
        const values = {
          spaceId,
          id: record.id,
          change,
          envelope: record.envelope,
          tombstone: record.tombstone,
          authorDevice: actor.deviceId,
          updatedAt: new Date(),
        };
        await tx
          .insert(syncRecord)
          .values(values)
          .onConflictDoUpdate({
            target: [syncRecord.spaceId, syncRecord.id],
            set: values,
          });
        addedBytes +=
          record.envelope.byteLength - (existing?.envelope.byteLength ?? 0);
        recordResults.push({ id: record.id, change });
      }

      // Documents: append updates under the next sequence numbers
      const docResults: DocAppendResult[] = [];
      const appended: Array<{
        docId: string;
        updates: Array<{ seq: number; envelope: Uint8Array }>;
      }> = [];
      for (const doc of docs) {
        const change = next++;
        const bytes = doc.envelopes.reduce(
          (sum, envelope) => sum + envelope.byteLength,
          0,
        );

        // Create the document on first write, refusing an id that belongs to another space. A
        // body its owner deleted in one of their spaces may move to another of theirs: that's a
        // note being shared, or coming back when sharing stops
        const [head] = await tx
          .insert(syncDoc)
          .values({
            id: doc.docId,
            spaceId,
            seq: doc.envelopes.length,
            change,
            logBytes: bytes,
          })
          .onConflictDoUpdate({
            target: syncDoc.id,
            set: {
              seq: sql`${syncDoc.seq} + ${doc.envelopes.length}`,
              change,
              logBytes: sql`case when ${syncDoc.deleted} then ${bytes} else ${syncDoc.logBytes} + ${bytes} end`,
              spaceId,
              deleted: false,
              updatedAt: new Date(),
            },
            where: or(
              and(eq(syncDoc.spaceId, spaceId), eq(syncDoc.deleted, false)),
              and(
                eq(syncDoc.deleted, true),
                sql`(select owner_id from space where id = ${syncDoc.spaceId}) = ${access.ownerId}`,
              ),
            ),
          })
          .returning({ seq: syncDoc.seq });
        if (!head)
          throw HttpError.conflict(
            "This note belongs to another space or was deleted. Sync and try again.",
            "doc_moved",
          );

        // Insert the updates with their sequence numbers
        const firstSeq = head.seq - doc.envelopes.length + 1;
        const updates = doc.envelopes.map((envelope, index) => ({
          seq: firstSeq + index,
          envelope,
        }));
        await tx.insert(syncDocUpdate).values(
          updates.map((update) => ({
            spaceId,
            docId: doc.docId,
            seq: update.seq,
            envelope: update.envelope,
            authorDevice: actor.deviceId,
          })),
        );
        docResults.push({ docId: doc.docId, firstSeq, lastSeq: head.seq });
        appended.push({ docId: doc.docId, updates });
        addedBytes += bytes;
      }

      // Storage accounting
      if (addedBytes !== 0)
        await tx
          .update(spaceSync)
          .set({ bytes: sql`${spaceSync.bytes} + ${addedBytes}` })
          .where(eq(spaceSync.spaceId, spaceId));
      return {
        records: recordResults,
        docs: docResults,
        change: counter!.change,
        appended,
      };
    });

    // Tell realtime after the commit
    for (const listener of this.listeners)
      listener({ spaceId, change: result.change, docs: result.appended });
    return {
      records: result.records,
      docs: result.docs,
      change: result.change,
    };
  }

  // ---------- Pull ---------- //

  /** Records and document heads that changed in a space after `since`, oldest first. */
  async changes(actor: SyncActor, spaceId: string, since: number, limit = 500) {
    await this.access(actor, spaceId, ROLE.viewer);
    const page = Math.min(Math.max(limit, 1), 1000);

    // Take a page of each kind, then merge by change so the cursor never skips anything
    const records = await this.db.primary
      .select({
        id: syncRecord.id,
        change: syncRecord.change,
        envelope: syncRecord.envelope,
        tombstone: syncRecord.tombstone,
      })
      .from(syncRecord)
      .where(and(eq(syncRecord.spaceId, spaceId), gt(syncRecord.change, since)))
      .orderBy(asc(syncRecord.change))
      .limit(page);
    const docs = await this.db.primary
      .select({
        docId: syncDoc.id,
        seq: syncDoc.seq,
        snapshotSeq: syncDoc.snapshotSeq,
        change: syncDoc.change,
        deleted: syncDoc.deleted,
      })
      .from(syncDoc)
      .where(and(eq(syncDoc.spaceId, spaceId), gt(syncDoc.change, since)))
      .orderBy(asc(syncDoc.change))
      .limit(page);

    // A full page may have more behind it: stop at the lowest change either full page reached,
    // so the next pull continues from there without skipping the other kind's items
    const ends = [
      records.length === page ? records.at(-1)!.change : null,
      docs.length === page ? docs.at(-1)!.change : null,
    ].filter((end) => end !== null);
    const full = ends.length > 0;
    const boundary = full ? Math.min(...ends) : Number.POSITIVE_INFINITY;
    const keptRecords = records.filter((row) => row.change <= boundary);
    const keptDocs = docs.filter((row) => row.change <= boundary);

    // The cursor is that boundary, or the space's counter when everything was returned
    const [counter] = await this.db.primary
      .select({ change: spaceSync.change })
      .from(spaceSync)
      .where(eq(spaceSync.spaceId, spaceId));
    const cursor = full ? boundary : Math.max(since, counter?.change ?? 0);
    return { records: keptRecords, docs: keptDocs, cursor, more: full };
  }

  /** A document's snapshot (if the device is behind it) and updates after `after`. */
  async docLog(actor: SyncActor, docId: string, after: number) {
    const doc = await this.doc(docId);
    await this.access(actor, doc.spaceId, ROLE.viewer);

    // Behind the snapshot: send it, then the updates that follow it
    let snapshot: { seq: number; envelope: Uint8Array } | undefined;
    let from = after;
    if (after < doc.snapshotSeq) {
      const envelope = doc.snapshotBlob
        ? await this.blobs.read(doc.snapshotBlob)
        : doc.snapshot!;
      snapshot = { seq: doc.snapshotSeq, envelope };
      from = doc.snapshotSeq;
    }

    // One page of updates
    const updates = await this.db.primary
      .select({ seq: syncDocUpdate.seq, envelope: syncDocUpdate.envelope })
      .from(syncDocUpdate)
      .where(
        and(
          eq(syncDocUpdate.spaceId, doc.spaceId),
          eq(syncDocUpdate.docId, docId),
          gt(syncDocUpdate.seq, from),
        ),
      )
      .orderBy(asc(syncDocUpdate.seq))
      .limit(DOC_PAGE + 1);
    return {
      docId,
      snapshot,
      updates: updates.slice(0, DOC_PAGE),
      more: updates.length > DOC_PAGE,
    };
  }

  // ---------- Compaction ---------- //

  /**
   * Replaces a document's snapshot with one covering every update up to `seq`, then drops those
   * updates from the log. A snapshot older than the current one is ignored.
   */
  async snapshot(
    actor: SyncActor,
    docId: string,
    seq: number,
    envelope: Uint8Array,
  ): Promise<number> {
    if (actor.link)
      throw HttpError.forbidden("Only members' devices compact notes.");
    const doc = await this.doc(docId);
    const access = await this.access(actor, doc.spaceId, ROLE.editor);
    if (envelope.byteLength > MAX_SNAPSHOT_BYTES)
      throw HttpError.badRequest("This note is too large to store.");
    if (seq > doc.seq)
      throw HttpError.badRequest(
        "The snapshot covers updates the server doesn't have.",
      );
    if (seq <= doc.snapshotSeq) return doc.snapshotSeq;
    this.assertEnvelope(envelope, KIND.snapshot, access, docId, actor.deviceId);

    // Big snapshots go to blob storage under a fresh key, written before the row points at it
    const blobKey =
      envelope.byteLength > INLINE_SNAPSHOT_BYTES
        ? `snapshots/${doc.spaceId}/${docId}/${seq}`
        : null;
    if (blobKey) await this.blobs.write(blobKey, envelope);

    const replaced = await this.db.primary.transaction(async (tx) => {
      // Swap the snapshot only if nobody compacted further meanwhile
      const [updated] = await tx
        .update(syncDoc)
        .set({
          snapshotSeq: seq,
          snapshot: blobKey ? null : envelope,
          snapshotBlob: blobKey,
          snapshotBytes: envelope.byteLength,
          updatedAt: new Date(),
        })
        .where(and(eq(syncDoc.id, docId), lte(syncDoc.snapshotSeq, seq - 1)))
        .returning({ id: syncDoc.id });
      if (!updated) return false;

      // Drop the covered log entries and fix up the byte counts
      const removed = await tx
        .delete(syncDocUpdate)
        .where(
          and(
            eq(syncDocUpdate.spaceId, doc.spaceId),
            eq(syncDocUpdate.docId, docId),
            lte(syncDocUpdate.seq, seq),
          ),
        )
        .returning({
          size: sql<number>`octet_length(${syncDocUpdate.envelope})`,
        });
      const removedBytes = removed.reduce(
        (sum, row) => sum + Number(row.size),
        0,
      );
      await tx
        .update(syncDoc)
        .set({
          logBytes: sql`greatest(${syncDoc.logBytes} - ${removedBytes}, 0)`,
        })
        .where(eq(syncDoc.id, docId));
      await tx
        .update(spaceSync)
        .set({
          bytes: sql`${spaceSync.bytes} + ${envelope.byteLength - doc.snapshotBytes - removedBytes}`,
        })
        .where(eq(spaceSync.spaceId, doc.spaceId));
      return true;
    });

    // Clean up whichever snapshot is no longer referenced
    if (replaced && doc.snapshotBlob) await this.blobs.delete(doc.snapshotBlob);
    if (!replaced && blobKey) await this.blobs.delete(blobKey);
    return replaced ? seq : (await this.doc(docId)).snapshotSeq;
  }

  /**
   * Deletes a note body for good once its note is deleted: the log and snapshot go, and other
   * devices see `deleted` in the space's changes and drop their copy.
   */
  async deleteDoc(actor: SyncActor, docId: string): Promise<void> {
    if (actor.link)
      throw HttpError.forbidden("Only members can delete a note.");
    const doc = await this.doc(docId);
    await this.access(actor, doc.spaceId, ROLE.editor);
    if (doc.deleted) return;

    await this.db.primary.transaction(async (tx) => {
      // Take a change number so the deletion reaches other devices
      const [counter] = await tx
        .update(spaceSync)
        .set({
          change: sql`${spaceSync.change} + 1`,
          bytes: sql`greatest(${spaceSync.bytes} - ${doc.logBytes + doc.snapshotBytes}, 0)`,
        })
        .where(eq(spaceSync.spaceId, doc.spaceId))
        .returning({ change: spaceSync.change });
      await tx
        .delete(syncDocUpdate)
        .where(
          and(
            eq(syncDocUpdate.spaceId, doc.spaceId),
            eq(syncDocUpdate.docId, docId),
          ),
        );
      await tx
        .update(syncDoc)
        .set({
          deleted: true,
          snapshot: null,
          snapshotSeq: 0,
          snapshotBlob: null,
          snapshotBytes: 0,
          logBytes: 0,
          change: counter!.change,
          updatedAt: new Date(),
        })
        .where(eq(syncDoc.id, docId));
    });
    if (doc.snapshotBlob) await this.blobs.delete(doc.snapshotBlob);
  }

  // ---------- Blobs ---------- //

  /**
   * Registers a blob upload and returns where to send the bytes. The declared size is reserved
   * against the owner's quota until the upload is confirmed or swept, so uploads started together
   * can't overrun it between them. Over quota, refuses.
   */
  async startBlobUpload(
    actor: SyncActor,
    spaceId: string,
    blobId: string,
    size: number,
  ): Promise<BlobTicket> {
    if (actor.link)
      throw HttpError.forbidden("Only members can add files to a note.");
    const access = await this.access(actor, spaceId, ROLE.editor);
    await this.assertCanWrite(access);
    if (size <= 0 || size > MAX_BLOB_BYTES)
      throw HttpError.badRequest("That file is too large to sync.");
    const limit = (await this.entitlements.forUser(access.ownerId)).quotas
      .storageBytes;

    await this.db.primary.transaction(async (tx) => {
      // One reservation at a time per owner, so two can't both take the last of the room
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`blob-room:${access.ownerId}`}, 0))`,
      );

      // Record the pending blob; a retry of the same upload keeps its reservation
      const [existing] = await tx
        .select()
        .from(syncBlob)
        .where(eq(syncBlob.id, blobId));
      if (existing) {
        if (existing.spaceId !== spaceId || existing.status !== "pending")
          throw HttpError.conflict(
            "That file is already uploaded.",
            "blob_exists",
          );
        if (existing.size !== size)
          throw HttpError.conflict(
            "That file changed since its upload started. Upload it again as a new file.",
            "blob_changed",
          );
        return;
      }
      if (limit !== undefined) {
        const [room] = await tx.execute<{ taken: string }>(
          sql`SELECT ${this.bytesTaken(access.ownerId)} AS taken`,
        );
        if (Number(room?.taken ?? 0) + size > limit)
          throw new HttpError(
            507,
            "storage_full",
            "Your storage is full, so new files won't sync until you make room or upgrade. Text keeps syncing.",
          );
      }
      const inserted = await tx
        .insert(syncBlob)
        .values({ id: blobId, spaceId, size, authorDevice: actor.deviceId })
        .onConflictDoNothing()
        .returning({ id: syncBlob.id });
      if (inserted.length === 0)
        throw HttpError.conflict(
          "That file is already uploaded.",
          "blob_exists",
        );
    });

    // Where the store can't cap or freeze uploads, look at what arrived once the link expires,
    // and again once an upload started just before then has had as long as any upload gets
    const key = blobKey(spaceId, blobId);
    if (!this.blobs.guardsUploads)
      for (const after of [
        TICKET_SECONDS * 1000 + BLOB_CHECK_GRACE_MS,
        PENDING_UPLOAD_MS,
      ])
        await this.queue.enqueue(
          BLOB_CHECK_QUEUE,
          { blobId, spaceId } satisfies BlobCheck,
          { runAt: new Date(Date.now() + after) },
        );
    return this.blobs.uploadTicket(key, size);
  }

  /** Confirms an upload: checks the stored size matches what was declared and counts it. */
  async finishBlobUpload(actor: SyncActor, blobId: string): Promise<void> {
    const [row] = await this.db.primary
      .select()
      .from(syncBlob)
      .where(eq(syncBlob.id, blobId));
    if (!row) throw HttpError.notFound();
    await this.access(actor, row.spaceId, ROLE.editor);
    if (row.status === "stored") return;

    // The bytes must be there, and no larger than declared
    const key = blobKey(row.spaceId, blobId);
    const stored = await this.blobs.size(key);
    if (stored === null)
      throw HttpError.conflict(
        "The file hasn't finished uploading. Try again.",
        "blob_missing",
      );
    if (stored > row.size) {
      await this.blobs.delete(key);
      await this.db.primary.delete(syncBlob).where(eq(syncBlob.id, blobId));
      throw HttpError.badRequest(
        "The uploaded file was larger than declared, so it was removed.",
      );
    }

    // Only the confirmation that flips it to stored counts its bytes
    await this.db.primary.transaction(async (tx) => {
      const flipped = await tx
        .update(syncBlob)
        .set({ status: "stored", size: stored })
        .where(and(eq(syncBlob.id, blobId), ne(syncBlob.status, "stored")))
        .returning({ id: syncBlob.id });
      if (flipped.length === 0) return;
      await tx
        .update(spaceSync)
        .set({ bytes: sql`${spaceSync.bytes} + ${stored}` })
        .where(eq(spaceSync.spaceId, row.spaceId));
    });
  }

  /**
   * Holds an upload to what its row allows once nobody can write to it any more
   * (`BLOB_CHECK_QUEUE`). Queued with each upload link for stores that can't cap or freeze
   * uploads, and for every store after a sweep. Bytes with no row left (an upload that landed
   * after its row was swept, or a cancelled one) are deleted. A pending upload larger than declared
   * loses its bytes. A stored blob whose size changed since it was confirmed was replaced through a
   * link still open, so it is removed and its bytes uncounted. Returns what was removed, if anything.
   */
  async checkBlob({
    blobId,
    spaceId,
  }: BlobCheck): Promise<"orphaned" | "oversized" | "replaced" | null> {
    const [row] = await this.db.primary
      .select()
      .from(syncBlob)
      .where(eq(syncBlob.id, blobId));

    // No row: whatever is at its key belongs to nothing (older jobs carry no space)
    if (!row) {
      if (!spaceId) return null;
      const key = blobKey(spaceId, blobId);
      if ((await this.blobs.size(key)) === null) return null;
      await this.blobs.delete(key);
      return "orphaned";
    }
    const key = blobKey(row.spaceId, blobId);
    const stored = await this.blobs.size(key);

    // Pending: the upload may still be confirmed, unless it is larger than declared
    if (row.status === "pending") {
      if (stored === null || stored <= row.size) return null;
      await this.blobs.delete(key);
      return "oversized";
    }

    // Stored: it must still be what was confirmed and counted
    if (stored === row.size) return null;
    await this.db.primary.transaction(async (tx) => {
      const removed = await tx
        .delete(syncBlob)
        .where(and(eq(syncBlob.id, blobId), eq(syncBlob.status, "stored")))
        .returning({ size: syncBlob.size });
      if (removed.length === 0) return;
      await tx
        .update(spaceSync)
        .set({
          bytes: sql`greatest(${spaceSync.bytes} - ${removed[0]!.size}, 0)`,
        })
        .where(eq(spaceSync.spaceId, row.spaceId));
    });
    await this.blobs.delete(key);
    return "replaced";
  }

  /** Where to download a stored blob from. */
  async blobDownload(
    actor: SyncActor,
    blobId: string,
  ): Promise<BlobTicket & { size: number }> {
    const [row] = await this.db.primary
      .select()
      .from(syncBlob)
      .where(and(eq(syncBlob.id, blobId), eq(syncBlob.status, "stored")));
    if (!row) throw HttpError.notFound();
    await this.access(actor, row.spaceId, ROLE.viewer);
    return {
      ...(await this.blobs.downloadTicket(blobKey(row.spaceId, blobId))),
      size: row.size,
    };
  }

  /**
   * Removes uploads left unconfirmed for `PENDING_UPLOAD_MS`, so they stop holding room. Run by a
   * scheduled job. An upload still in flight could land after its row is gone, so each one is
   * checked again (`checkBlob`) once as long again has passed. A retry with the same id after the
   * sweep simply starts afresh.
   */
  async sweepPendingBlobs(olderThanMs = PENDING_UPLOAD_MS): Promise<number> {
    const stale = await this.db.primary
      .delete(syncBlob)
      .where(
        and(
          eq(syncBlob.status, "pending"),
          lte(syncBlob.createdAt, new Date(Date.now() - olderThanMs)),
        ),
      )
      .returning({ id: syncBlob.id, spaceId: syncBlob.spaceId });
    for (const row of stale) {
      await this.blobs.delete(blobKey(row.spaceId, row.id));
      await this.queue.enqueue(
        BLOB_CHECK_QUEUE,
        { blobId: row.id, spaceId: row.spaceId } satisfies BlobCheck,
        { runAt: new Date(Date.now() + PENDING_UPLOAD_MS) },
      );
    }
    return stale.length;
  }

  // ---------- Usage ---------- //

  /** Ciphertext bytes stored across every space a person owns. */
  async storageUsed(ownerId: string): Promise<number> {
    const [row] = await this.db.primary
      .select({ bytes: sql<string>`coalesce(sum(${spaceSync.bytes}), 0)` })
      .from(spaceSync)
      .innerJoin(space, eq(space.id, spaceSync.spaceId))
      .where(eq(space.ownerId, ownerId));
    return Number(row?.bytes ?? 0);
  }

  // ---------- Realtime support ---------- //

  /** Throws 404 unless the actor can read the space. Used when subscribing to live updates. */
  async assertReadable(
    actor: SyncActor,
    spaceId: string,
  ): Promise<SpaceAccess> {
    return this.access(actor, spaceId, ROLE.viewer);
  }

  /** The space a document belongs to, if the actor can read it; otherwise 404. */
  async readableDocSpace(
    actor: SyncActor,
    docId: string,
  ): Promise<SpaceAccess> {
    const doc = await this.doc(docId);
    return this.access(actor, doc.spaceId, ROLE.viewer);
  }

  // ---------- Checks ---------- //

  /**
   * The caller's access to a space, or 404 when they don't hold at least `role`. In a personal
   * space that's the owner's grant; in a shared one the member's role, and only while they have a
   * grant at the current epoch (someone removed loses access at once, before the key rotates); for
   * a link session, the link's role in its own space, and writing needs a guest key. A browser
   * whose plan opens only what's shared with it is refused its own personal space with a 403.
   */
  private async access(
    actor: SyncActor,
    spaceId: string,
    role: number,
  ): Promise<SpaceAccess> {
    // Someone using a link reaches only the link's space, with its role
    if (actor.link) {
      const link = actor.link;
      if (link.spaceId !== spaceId || link.role < role)
        throw HttpError.notFound();
      if (role >= ROLE.editor && !link.guest) throw HttpError.notFound();
      const [row] = await this.db.primary
        .select({
          spaceId: space.id,
          ownerId: space.ownerId,
          epoch: space.epoch,
          kind: space.kind,
        })
        .from(space)
        .where(eq(space.id, spaceId));
      if (!row) throw HttpError.notFound();
      return { ...row, role: link.role };
    }

    // A member with a key at the current epoch
    if (!actor.userId) throw HttpError.notFound();
    const [row] = await this.db.primary
      .select({
        spaceId: space.id,
        ownerId: space.ownerId,
        epoch: space.epoch,
        kind: space.kind,
        grantRole: spaceGrant.role,
        memberRole: spaceMember.role,
      })
      .from(space)
      .innerJoin(
        spaceGrant,
        and(
          eq(spaceGrant.spaceId, space.id),
          eq(spaceGrant.epoch, space.epoch),
        ),
      )
      .leftJoin(
        spaceMember,
        and(
          eq(spaceMember.spaceId, space.id),
          eq(spaceMember.userId, actor.userId),
        ),
      )
      .where(and(eq(space.id, spaceId), eq(spaceGrant.userId, actor.userId)));
    const held = row?.kind === "personal" ? row.grantRole : row?.memberRole;
    if (!row || held === null || held === undefined || held < role)
      throw HttpError.notFound();
    if (row.kind === "personal") assertReachesPersonal(actor.webScope);
    return {
      spaceId: row.spaceId,
      ownerId: row.ownerId,
      epoch: row.epoch,
      kind: row.kind,
      role: held,
    };
  }

  /** Writing needs the space owner's plan to include sync. */
  private async assertCanWrite(access: SpaceAccess): Promise<void> {
    const owner = await this.entitlements.forUser(access.ownerId);
    if (!owner.features.sync) {
      throw new HttpError(
        402,
        "sync_unavailable",
        "Sync isn't included in this plan, so changes stay on your devices. You can still download everything.",
      );
    }
  }

  /**
   * Bytes an owner has taken or reserved, as one SQL expression so it reads a single snapshot:
   * ciphertext stored across their spaces plus blob uploads started but not yet confirmed.
   */
  private bytesTaken(ownerId: string) {
    return sql`(
      SELECT coalesce(sum(${spaceSync.bytes}), 0) FROM ${spaceSync}
      JOIN ${space} ON ${space.id} = ${spaceSync.spaceId} WHERE ${space.ownerId} = ${ownerId}
    ) + (
      SELECT coalesce(sum(${syncBlob.size}), 0) FROM ${syncBlob}
      JOIN ${space} ON ${space.id} = ${syncBlob.spaceId}
      WHERE ${space.ownerId} = ${ownerId} AND ${syncBlob.status} = 'pending'
    )`;
  }

  /** Throws when an envelope's header doesn't match the request. */
  private assertEnvelope(
    envelope: Uint8Array,
    kind: (typeof KIND)[keyof typeof KIND],
    access: SpaceAccess,
    objectId: string,
    deviceId: string,
  ): void {
    const problem = checkEnvelope(envelope, {
      kind,
      spaceId: access.spaceId,
      objectId,
      deviceId,
      currentEpoch: access.epoch,
    });
    if (problem)
      throw HttpError.badRequest(
        `An encrypted item ${problem}.`,
        "bad_envelope",
      );
  }

  /** Loads a document's head or 404s. */
  private async doc(docId: string) {
    const [row] = await this.db.primary
      .select()
      .from(syncDoc)
      .where(eq(syncDoc.id, docId));
    if (!row) throw HttpError.notFound();
    return row;
  }
}

/** Storage key for a blob's bytes. */
export function blobKey(spaceId: string, blobId: string): string {
  return `blobs/${spaceId}/${blobId}`;
}
