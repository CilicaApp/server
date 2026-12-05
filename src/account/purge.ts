import { and, eq, ne, sql } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/database.ts";
import { entitlement, member, space, user } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { JobQueue } from "../jobs/queue.ts";
import type { Sharing } from "../sharing/sharing.ts";
import type { SpaceEraser } from "../sync/erase.ts";

/** The ban reason that marks an account waiting to be deleted. */
const DELETING = "Deleting";

/** Queue for account deletion. */
const QUEUE = "account.purge";

/**
 * Deletes an account and everything the server holds for it (plan §5, account lifecycle): its
 * spaces with their records, note logs, snapshots and files, its keys and devices, and the account
 * itself. Runs as a job so a large account doesn't hold up a request, and suspends the account
 * first so nothing new arrives meanwhile.
 *
 * Shared spaces the person owned go with them; other members keep whatever their devices already
 * hold. Shared spaces they were in are marked for a new key, as when someone leaves. Their own
 * copies on their devices are never touched.
 */
export class AccountPurge {
  constructor(
    private readonly db: Database,
    private readonly auth: Auth,
    private readonly spaces: SpaceEraser,
    private readonly sharing: Pick<Sharing, "leaveAll" | "afterLeavingAll">,
    private readonly queue: JobQueue,
    private readonly audit: AuditLog,
  ) {}

  /**
   * Suspends the account, signs it out and queues its deletion. Refuses to remove the server's
   * only owner, or an organisation's only owner, so neither is left without one.
   */
  async schedule(userId: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      // Lock the owners not already being deleted, so two deletions can't each remove the other
      const owners = await tx
        .select({ id: user.id })
        .from(user)
        .where(
          and(
            eq(user.role, "owner"),
            sql`coalesce(${user.banReason}, '') <> ${DELETING}`,
          ),
        )
        .for("update");
      if (owners.length === 1 && owners[0]!.id === userId)
        throw HttpError.conflict(
          "This is the server's only owner. Make someone else an owner first.",
          "last_owner",
        );

      // Each organisation they own needs another owner
      const owned = await tx
        .select({ organizationId: member.organizationId })
        .from(member)
        .where(and(eq(member.userId, userId), eq(member.role, "owner")));
      for (const { organizationId } of owned) {
        const [other] = await tx
          .select({ userId: member.userId })
          .from(member)
          .where(
            and(
              eq(member.organizationId, organizationId),
              eq(member.role, "owner"),
              ne(member.userId, userId),
            ),
          )
          .limit(1);
        if (!other)
          throw HttpError.conflict(
            "This account is an organisation's only owner. Make someone else its owner, or remove the organisation, first.",
            "last_owner",
          );
      }

      // Suspend and record it together
      const [updated] = await tx
        .update(user)
        .set({ banned: true, banReason: DELETING })
        .where(eq(user.id, userId))
        .returning({ email: user.email });
      if (!updated)
        throw HttpError.notFound("There's no account with that id.");
      await this.audit.record(
        actor,
        {
          action: "account.delete",
          targetType: "user",
          targetId: userId,
          after: { email: updated.email },
        },
        tx,
      );
    });

    // Sign out and queue the deletion (both safe to repeat)
    const ctx = await this.auth.$context;
    await ctx.internalAdapter.deleteUserSessions(userId);
    await this.queue.enqueue(
      QUEUE,
      { userId },
      { dedupeKey: userId, maxAttempts: 10 },
    );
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
    await this.spaces.erase(spaces);

    // Shared spaces they were in owe a new key. Entitlements point at the account by id only;
    // everything else cascades from the account
    const left = await this.db.primary.transaction(async (tx) => {
      const left = await this.sharing.leaveAll(userId, tx);
      await tx
        .delete(entitlement)
        .where(
          and(
            eq(entitlement.subjectType, "user"),
            eq(entitlement.subjectId, userId),
          ),
        );
      await tx.delete(user).where(eq(user.id, userId));
      return left;
    });
    await this.sharing.afterLeavingAll(userId, left);
  }
}
