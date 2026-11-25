import { and, eq, inArray } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/database.ts";
import {
  entitlement,
  space,
  syncBlob,
  syncDoc,
  syncDocUpdate,
  syncRecord,
  user,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { JobQueue } from "../jobs/queue.ts";
import type { BlobStore } from "../storage/blob-store.ts";
import { blobKey } from "../sync/sync.ts";

/** Queue for account deletion. */
const QUEUE = "account.purge";

/**
 * Deletes an account and everything the server holds for it (plan §5, account lifecycle): its
 * spaces with their records, note logs, snapshots and files, its keys and devices, and the account
 * itself. Runs as a job so a large account doesn't hold up a request, and suspends the account
 * first so nothing new arrives meanwhile.
 *
 * Shared spaces the person owned go with them; other members keep whatever their devices already
 * hold. Their own copies on their devices are never touched.
 */
export class AccountPurge {
  constructor(
    private readonly db: Database,
    private readonly auth: Auth,
    private readonly blobs: BlobStore,
    private readonly queue: JobQueue,
    private readonly audit: AuditLog,
  ) {}

  /** Suspends the account, signs it out and queues its deletion. */
  async schedule(userId: string, actor: Actor): Promise<void> {
    const [row] = await this.db.primary
      .update(user)
      .set({ banned: true, banReason: "Deleting" })
      .where(eq(user.id, userId))
      .returning({ email: user.email });
    if (!row) throw HttpError.notFound("There's no account with that id.");
    const ctx = await this.auth.$context;
    await ctx.internalAdapter.deleteUserSessions(userId);
    await this.queue.enqueue(
      QUEUE,
      { userId },
      { dedupeKey: userId, maxAttempts: 10 },
    );
    await this.audit.record(actor, {
      action: "account.delete",
      targetType: "user",
      targetId: userId,
      after: { email: row.email },
    });
  }

  /** Registers the worker that does the deletion. */
  registerWorker(onDeleted: (userId: string) => Promise<void>): void {
    this.queue.register<{ userId: string }>(
      QUEUE,
      async (job) => {
        await this.purge(job.payload.userId);
        await onDeleted(job.payload.userId);
      },
      { concurrency: 2, leaseMs: 10 * 60_000 },
    );
  }

  /** Deletes stored files first, then rows. Safe to run again if it stops part way. */
  private async purge(userId: string): Promise<void> {
    const spaces = (
      await this.db.primary
        .select({ id: space.id })
        .from(space)
        .where(eq(space.ownerId, userId))
    ).map((row) => row.id);

    if (spaces.length > 0) {
      // Files and large snapshots in blob storage
      const blobs = await this.db.primary
        .select({ id: syncBlob.id, spaceId: syncBlob.spaceId })
        .from(syncBlob)
        .where(inArray(syncBlob.spaceId, spaces));
      for (const blob of blobs)
        await this.blobs.delete(blobKey(blob.spaceId, blob.id));
      const snapshots = await this.db.primary
        .select({ key: syncDoc.snapshotBlob })
        .from(syncDoc)
        .where(inArray(syncDoc.spaceId, spaces));
      for (const snapshot of snapshots)
        if (snapshot.key) await this.blobs.delete(snapshot.key);

      // Partitioned tables have no foreign keys, so clear them by space
      await this.db.primary
        .delete(syncDocUpdate)
        .where(inArray(syncDocUpdate.spaceId, spaces));
      await this.db.primary
        .delete(syncRecord)
        .where(inArray(syncRecord.spaceId, spaces));
    }

    // Entitlements point at the account by id only; everything else cascades from the account
    await this.db.primary
      .delete(entitlement)
      .where(
        and(
          eq(entitlement.subjectType, "user"),
          eq(entitlement.subjectId, userId),
        ),
      );
    await this.db.primary.delete(user).where(eq(user.id, userId));
  }
}
