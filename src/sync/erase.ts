import { inArray } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import {
  space,
  syncBlob,
  syncDoc,
  syncDocUpdate,
  syncRecord,
} from "../db/schema/index.ts";
import type { BlobStore } from "../storage/blob-store.ts";
import { blobKey } from "./sync.ts";

/**
 * Erases spaces and everything stored for them: files and large snapshots in blob storage, the
 * partitioned record and note-log tables (which have no foreign keys), then the space rows, whose
 * deletion cascades to members, grants, invites, share links and sync state. Used when an account
 * is deleted and when someone starts their notes over.
 *
 * Blob storage can't join a database transaction, so files go first: a run that stops part way
 * leaves rows pointing at files already gone, and running it again finishes the job.
 */
export class SpaceEraser {
  constructor(
    private readonly db: Database,
    private readonly blobs: BlobStore,
  ) {}

  /** Erases `spaceIds`. Safe to run again with the same ids. */
  async erase(spaceIds: readonly string[]): Promise<void> {
    if (spaceIds.length === 0) return;
    const ids = [...spaceIds];

    // Files and large snapshots in blob storage
    const blobs = await this.db.primary
      .select({ id: syncBlob.id, spaceId: syncBlob.spaceId })
      .from(syncBlob)
      .where(inArray(syncBlob.spaceId, ids));
    for (const blob of blobs)
      await this.blobs.delete(blobKey(blob.spaceId, blob.id));
    const snapshots = await this.db.primary
      .select({ key: syncDoc.snapshotBlob })
      .from(syncDoc)
      .where(inArray(syncDoc.spaceId, ids));
    for (const snapshot of snapshots)
      if (snapshot.key) await this.blobs.delete(snapshot.key);

    // Partitioned tables, then the spaces themselves
    await this.db.primary
      .delete(syncDocUpdate)
      .where(inArray(syncDocUpdate.spaceId, ids));
    await this.db.primary
      .delete(syncRecord)
      .where(inArray(syncRecord.spaceId, ids));
    await this.db.primary.delete(space).where(inArray(space.id, ids));
  }
}
