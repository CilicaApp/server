import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { FeatureDescriptor } from "../capabilities/capabilities.ts";
import type { SecretBox } from "../crypto/secret-box.ts";
import type { Database } from "../db/database.ts";
import {
  type RemoteSchedule,
  remoteTask,
  remoteTaskRun,
  runnerKey,
  runnerNode,
  space,
  user,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Entitlements } from "../plans/entitlements.ts";
import type { Settings } from "../settings/settings.ts";
import type { JobClaims } from "./job-tokens.ts";
import type { PublicRunner, RunnerKeys } from "./runner-keys.ts";
import { RemoteScheduler } from "./schedule.ts";

// ---------- Input ---------- //

/** Bytes as unpadded base64url. */
const b64 = (max: number) =>
  z
    .string()
    .max(Math.ceil((max * 4) / 3) + 4)
    .regex(/^[A-Za-z0-9_-]*$/, "must be base64url")
    .transform((value) => new Uint8Array(Buffer.from(value, "base64url")));

const hour = z.number().int().min(0).max(23);
const minute = z.number().int().min(0).max(59);

/** The schedule the owner hands over, as the app words it. */
export const scheduleSchema: z.ZodType<RemoteSchedule> = z.discriminatedUnion(
  "type",
  [
    z.object({ type: z.literal("daily"), hour, minute }),
    z.object({
      type: z.literal("weekly"),
      weekday: z.number().int().min(0).max(6),
      hour,
      minute,
    }),
    z.object({
      type: z.literal("every_n_days"),
      days: z.number().int().min(1).max(365),
      hour,
      minute,
    }),
  ],
);

const timeZone = z
  .string()
  .min(1)
  .max(64)
  .refine(RemoteScheduler.isTimeZone, "isn't a time zone this server knows");

/** `PUT /api/v1/tasks/remote/:id`. */
export const registerSchema = z.object({
  runnerId: z.uuid(),
  runnerKeyId: z.string().regex(/^[0-9a-f]{16}$/),
  sealedKey: b64(64 * 1024),
  keyEpoch: z.number().int().min(0),
  scopeTag: b64(32).refine((tag) => tag.byteLength === 32, "must be 32 bytes"),
  schedule: scheduleSchema,
  timeZone,
  model: z.string().trim().min(1).max(200).nullish(),
});
export type RegisterInput = z.output<typeof registerSchema>;

/** `PATCH /api/v1/tasks/remote/:id`. */
export const rescheduleSchema = z.object({
  schedule: scheduleSchema,
  timeZone,
});
export type RescheduleInput = z.output<typeof rescheduleSchema>;

// ---------- Views ---------- //

/** A remote task as its owner's devices and the dashboard see it. Never the key. */
export interface RemoteTaskView {
  taskId: string;
  status: "active" | "needs_key";
  reason: string | null;
  keyEpoch: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

/** How long a node's runner heartbeat counts as healthy. */
const HEALTHY_FOR_MS = 3 * 60_000;

/** How long an uncollected result is kept. */
export const RESULT_TTL_MS = 30 * 24 * 60 * 60_000;

/** How long run metadata is kept for the dashboard. */
export const RUN_HISTORY_MS = 90 * 24 * 60 * 60_000;

// ---------- RemoteTasks ---------- //

/**
 * Remote scheduled tasks (plan §12), from the owner's side and the admin's: whether the server
 * offers them, handing over and destroying task keys, the schedule, run outcomes waiting for the
 * owner's devices, and the dashboard's metadata. The task key is sealed to the runner by the
 * owner's device and sealed again here under the master key; only a runner process opens it.
 */
export class RemoteTasks {
  readonly scheduler = new RemoteScheduler();

  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly settings: Settings,
    private readonly entitlements: Entitlements,
    private readonly runnerKeys: RunnerKeys,
    private readonly audit: AuditLog,
    /** Whether the AI gateway has a model to run with. */
    private readonly aiAvailable: () => Promise<boolean>,
  ) {}

  // ---------- Availability ---------- //

  /** Whether this server runs tasks at all: switched on, a runner key, a healthy runner, and AI. */
  async offered(): Promise<boolean> {
    if (!(await this.settings.get("remoteTasks.enabled"))) return false;
    if (!(await this.runnerKeys.active())) return false;
    if (!(await this.aiAvailable())) return false;
    const [healthy] = await this.db.reader
      .select({ n: count() })
      .from(runnerNode)
      .where(
        and(
          isNotNull(runnerNode.version),
          sql`${runnerNode.seenAt} > now() - make_interval(secs => ${HEALTHY_FOR_MS / 1000})`,
        ),
      );
    return (healthy?.n ?? 0) > 0;
  }

  /** The capabilities probe: `remoteTasks` while the server runs tasks. */
  async feature(): Promise<FeatureDescriptor | null> {
    return (await this.offered()) ? {} : null;
  }

  /** The runner to seal a task key to, when this account may run tasks on the server. */
  async runnerFor(userId: string): Promise<PublicRunner | null> {
    if (!(await this.offered())) return null;
    const { features } = await this.entitlements.forUser(userId);
    if (!features.remoteTasks || !features.ai) return null;
    return this.runnerKeys.active();
  }

  // ---------- Handing over ---------- //

  /**
   * Stores a task key the owner's device sealed to the runner, with its schedule, replacing any
   * key the task had. Refuses a key for another runner key or an older space key, and more tasks
   * than the plan allows.
   */
  async register(
    userId: string,
    taskId: string,
    input: RegisterInput,
  ): Promise<RemoteTaskView> {
    // The plan and the runner
    const { features, quotas } = await this.entitlements.forUser(userId);
    if (!features.remoteTasks || !features.ai)
      throw new HttpError(
        402,
        "not_included",
        "Your plan doesn't include running tasks on the server. Choose a computer to run this task instead.",
      );
    const runner = await this.runnerKeys.active();
    if (!runner || !(await this.offered()))
      throw new HttpError(
        503,
        "remote_tasks_unavailable",
        "This server isn't running scheduled tasks right now. Choose a computer to run this task, or try again later.",
      );
    if (input.runnerId !== runner.id || input.runnerKeyId !== runner.keyId)
      throw new HttpError(
        409,
        "runner_key_changed",
        "The server's task runner has a new key. Check it in the task's settings, then try again.",
      );

    // The key must hold the personal space's current key
    const personal = await this.personalSpace(userId);
    if (!personal)
      throw HttpError.badRequest("Set up encryption on this account first.");
    if (input.keyEpoch !== personal.epoch)
      throw new HttpError(
        409,
        "key_outdated",
        "Your account's key changed while this was being set up. Try again.",
      );

    // Within the plan's number of tasks, not counting this one
    const existing = await this.row(taskId);
    if (existing && existing.userId !== userId) throw HttpError.notFound();
    if (quotas.remoteTasks !== undefined && !existing) {
      const [held] = await this.db.primary
        .select({ n: count() })
        .from(remoteTask)
        .where(eq(remoteTask.userId, userId));
      if ((held?.n ?? 0) >= quotas.remoteTasks)
        throw new HttpError(
          402,
          "quota_exceeded",
          `Your plan runs up to ${quotas.remoteTasks} tasks on the server. Move another task to a computer first, or upgrade your plan.`,
        );
    }

    // Store it sealed, scheduled from now
    const now = new Date();
    const nextRunAt = this.scheduler.jitter(
      this.scheduler.next(
        input.schedule,
        input.timeZone,
        now,
        existing?.lastScheduledAt,
      ),
    );
    const sealedKey = await this.box.seal(
      Buffer.from(input.sealedKey).toString("base64url"),
      keyContext(taskId),
    );
    const values = {
      runnerKeyId: runner.id,
      sealedKey,
      keyEpoch: input.keyEpoch,
      scopeTag: input.scopeTag,
      schedule: input.schedule,
      timeZone: input.timeZone,
      model: input.model ?? null,
      nextRunAt,
      reason: null,
      updatedAt: now,
    };
    await this.db.primary
      .insert(remoteTask)
      .values({ id: taskId, userId, ...values })
      .onConflictDoUpdate({
        target: remoteTask.id,
        set: values,
        where: eq(remoteTask.userId, userId),
      });
    return (await this.view(userId, taskId))!;
  }

  /** A new schedule for a task the server runs. The key stays as it is. */
  async reschedule(
    userId: string,
    taskId: string,
    input: RescheduleInput,
  ): Promise<RemoteTaskView> {
    const existing = await this.row(taskId);
    if (!existing || existing.userId !== userId) throw HttpError.notFound();
    const nextRunAt = this.scheduler.jitter(
      this.scheduler.next(
        input.schedule,
        input.timeZone,
        new Date(),
        existing.lastScheduledAt,
      ),
    );
    await this.db.primary
      .update(remoteTask)
      .set({
        schedule: input.schedule,
        timeZone: input.timeZone,
        nextRunAt,
        updatedAt: new Date(),
      })
      .where(and(eq(remoteTask.id, taskId), eq(remoteTask.userId, userId)));
    return (await this.view(userId, taskId))!;
  }

  /** Destroys a task's key. Runs already queued stop at their start. */
  async remove(userId: string, taskId: string): Promise<void> {
    const deleted = await this.db.primary
      .delete(remoteTask)
      .where(and(eq(remoteTask.id, taskId), eq(remoteTask.userId, userId)))
      .returning({ id: remoteTask.id });
    if (deleted.length === 0) throw HttpError.notFound();
  }

  // ---------- The owner's devices ---------- //

  /** The account's server-run tasks, and every run outcome not collected yet. */
  async forOwner(userId: string) {
    const rows = await this.db.primary
      .select()
      .from(remoteTask)
      .where(eq(remoteTask.userId, userId));
    const personal = await this.personalSpace(userId);
    const runner = await this.runnerKeys.active();
    const runs = await this.db.primary
      .select({
        runId: remoteTaskRun.id,
        taskId: remoteTaskRun.taskId,
        status: remoteTaskRun.status,
        startedAt: remoteTaskRun.startedAt,
        finishedAt: remoteTaskRun.finishedAt,
        errorCode: remoteTaskRun.errorCode,
        envelope: remoteTaskRun.envelope,
      })
      .from(remoteTaskRun)
      .where(
        and(
          eq(remoteTaskRun.userId, userId),
          isNull(remoteTaskRun.deliveredAt),
          inArray(remoteTaskRun.status, ["succeeded", "failed"]),
        ),
      )
      .orderBy(remoteTaskRun.finishedAt)
      .limit(100);
    return {
      tasks: rows.map((row) => toView(row, personal?.epoch ?? 0, runner?.id)),
      runs: runs.map((run) => ({
        ...run,
        envelope: run.envelope
          ? Buffer.from(run.envelope).toString("base64url")
          : null,
      })),
    };
  }

  /** One of the owner's devices collected a run's outcome: the server drops the result. */
  async acknowledge(userId: string, runId: string): Promise<void> {
    const done = await this.db.primary
      .update(remoteTaskRun)
      .set({ deliveredAt: new Date(), envelope: null })
      .where(and(eq(remoteTaskRun.id, runId), eq(remoteTaskRun.userId, userId)))
      .returning({ id: remoteTaskRun.id });
    if (done.length === 0) throw HttpError.notFound();
  }

  // ---------- The runner's reads ---------- //

  /**
   * What a job token may read: the owner's personal space, while its run is running. `null` for
   * a run that ended or a token for someone else.
   */
  async jobScope(
    claims: JobClaims,
  ): Promise<{ userId: string; spaceId: string } | null> {
    const [run] = await this.db.primary
      .select({
        userId: remoteTaskRun.userId,
        taskId: remoteTaskRun.taskId,
        status: remoteTaskRun.status,
      })
      .from(remoteTaskRun)
      .where(eq(remoteTaskRun.id, claims.runId));
    if (
      !run ||
      run.status !== "running" ||
      run.userId !== claims.userId ||
      run.taskId !== claims.taskId
    )
      return null;
    const personal = await this.personalSpace(claims.userId);
    return personal ? { userId: claims.userId, spaceId: personal.id } : null;
  }

  // ---------- The dashboard ---------- //

  /** Counts, recent runs by outcome, and runner health, by metadata only. */
  async overview() {
    const [tasks] = await this.db.reader
      .select({
        total: count(),
        waiting:
          sql<number>`count(*) FILTER (WHERE ${remoteTask.reason} IS NOT NULL)`.mapWith(
            Number,
          ),
      })
      .from(remoteTask);
    const outcomes = await this.db.reader
      .select({ status: remoteTaskRun.status, n: count() })
      .from(remoteTaskRun)
      .where(sql`${remoteTaskRun.createdAt} > now() - interval '24 hours'`)
      .groupBy(remoteTaskRun.status);
    const nodes = await this.db.reader
      .select()
      .from(runnerNode)
      .orderBy(desc(runnerNode.seenAt));
    const runner = await this.runnerKeys.active();
    const byStatus = Object.fromEntries(
      outcomes.map((row) => [row.status, row.n]),
    );
    return {
      enabled: await this.settings.get("remoteTasks.enabled"),
      offered: await this.offered(),
      concurrency: await this.settings.get("remoteTasks.concurrency"),
      maxRunMinutes: await this.settings.get("remoteTasks.maxRunMinutes"),
      tasks: { total: tasks?.total ?? 0, waitingForOwner: tasks?.waiting ?? 0 },
      last24h: {
        queued: byStatus.queued ?? 0,
        running: byStatus.running ?? 0,
        succeeded: byStatus.succeeded ?? 0,
        failed: byStatus.failed ?? 0,
      },
      runner: runner
        ? {
            id: runner.id,
            keyId: runner.keyId,
            createdAt: runner.createdAt.toISOString(),
          }
        : null,
      nodes: nodes.map((node) => ({
        id: node.id,
        version: node.version,
        problem: node.problem,
        running: node.running,
        seenAt: node.seenAt.toISOString(),
        healthy:
          node.version !== null &&
          Date.now() - node.seenAt.getTime() < HEALTHY_FOR_MS,
      })),
    };
  }

  /** Runs, newest first, optionally one account's or one status, by metadata only. */
  async runs(query: {
    userId?: string;
    status?: "queued" | "running" | "succeeded" | "failed";
    before?: string;
    limit?: number;
  }) {
    const filters = [
      query.userId ? eq(remoteTaskRun.userId, query.userId) : undefined,
      query.status ? eq(remoteTaskRun.status, query.status) : undefined,
      query.before ? lt(remoteTaskRun.id, query.before) : undefined,
    ];
    return this.db.reader
      .select({
        id: remoteTaskRun.id,
        taskId: remoteTaskRun.taskId,
        userId: remoteTaskRun.userId,
        email: user.email,
        status: remoteTaskRun.status,
        scheduledFor: remoteTaskRun.scheduledFor,
        startedAt: remoteTaskRun.startedAt,
        finishedAt: remoteTaskRun.finishedAt,
        errorCode: remoteTaskRun.errorCode,
        attempts: remoteTaskRun.attempts,
        delivered: sql<boolean>`${remoteTaskRun.deliveredAt} IS NOT NULL`,
      })
      .from(remoteTaskRun)
      .leftJoin(user, eq(user.id, remoteTaskRun.userId))
      .where(and(...filters))
      .orderBy(desc(remoteTaskRun.id))
      .limit(Math.min(query.limit ?? 50, 200));
  }

  /** An account's server-run tasks, by metadata only. */
  async forAccount(userId: string) {
    const rows = await this.db.reader
      .select()
      .from(remoteTask)
      .where(eq(remoteTask.userId, userId));
    const personal = await this.personalSpace(userId);
    const runner = await this.runnerKeys.active();
    return rows.map((row) => ({
      ...toView(row, personal?.epoch ?? 0, runner?.id),
      scheduleType: row.schedule.type,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /** An admin stops a task: its key is destroyed and its owner sees it needs turning on again. */
  async adminRemove(taskId: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [removed] = await tx
        .delete(remoteTask)
        .where(eq(remoteTask.id, taskId))
        .returning({ id: remoteTask.id, userId: remoteTask.userId });
      if (!removed) throw HttpError.notFound();
      await this.audit.record(
        actor,
        {
          action: "remote_tasks.task.delete",
          targetType: "remote_task",
          targetId: taskId,
          before: { accountId: removed.userId },
        },
        tx,
      );
    });
  }

  // ---------- Helpers ---------- //

  /** A task's row. */
  async row(taskId: string) {
    const [row] = await this.db.primary
      .select()
      .from(remoteTask)
      .where(eq(remoteTask.id, taskId));
    return row;
  }

  /** The task key of a task, opened from the master key's seal (still sealed to the runner). */
  async sealedKey(taskId: string, sealed: string): Promise<string> {
    return this.box.open(sealed, keyContext(taskId));
  }

  /** The account's personal space and its current epoch. */
  async personalSpace(userId: string) {
    const [row] = await this.db.primary
      .select({ id: space.id, epoch: space.epoch })
      .from(space)
      .where(and(eq(space.ownerId, userId), eq(space.kind, "personal")));
    return row;
  }

  /** One task as its owner sees it. */
  private async view(
    userId: string,
    taskId: string,
  ): Promise<RemoteTaskView | undefined> {
    const row = await this.row(taskId);
    if (!row || row.userId !== userId) return undefined;
    const personal = await this.personalSpace(userId);
    return toView(
      row,
      personal?.epoch ?? 0,
      (await this.runnerKeys.active())?.id,
    );
  }
}

/** What the master-key seal of a task key is bound to. */
function keyContext(taskId: string): string {
  return `remote-task-key:${taskId}`;
}

/** A task row as its owner sees it: why its key can't be used, worked out now. */
function toView(
  row: typeof remoteTask.$inferSelect,
  epoch: number,
  activeRunner: string | undefined,
): RemoteTaskView {
  const reason =
    row.reason ??
    (row.runnerKeyId !== activeRunner
      ? "runner_key_changed"
      : row.keyEpoch < epoch
        ? "space_key_rotated"
        : null);
  return {
    taskId: row.id,
    status: reason ? "needs_key" : "active",
    reason,
    keyEpoch: row.keyEpoch,
    nextRunAt: reason ? null : row.nextRunAt.toISOString(),
    lastRunAt: row.lastScheduledAt?.toISOString() ?? null,
  };
}
