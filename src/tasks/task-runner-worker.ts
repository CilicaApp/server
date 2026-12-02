import { hostname } from "node:os";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import {
  type RemoteSchedule,
  remoteTask,
  remoteTaskRun,
  runnerNode,
} from "../db/schema/index.ts";
import type { Job, JobQueue } from "../jobs/queue.ts";
import type { Keys } from "../keys/keys.ts";
import { keyDirectoryJson } from "../keys/routes.ts";
import type { Logger } from "../logger.ts";
import type { Entitlements } from "../plans/entitlements.ts";
import type { Settings } from "../settings/settings.ts";
import type { Webhooks } from "../webhooks/webhooks.ts";
import type { JobTokens } from "./job-tokens.ts";
import {
  includesServerRuns,
  RESULT_TTL_MS,
  RUN_HISTORY_MS,
  type RemoteTasks,
} from "./remote-tasks.ts";
import {
  type RunnerBinary,
  type RunnerOutput,
  RunnerUnavailable,
} from "./runner-binary.ts";
import type { RunnerKeys } from "./runner-keys.ts";

/** Queue that starts due runs, every minute. */
export const DISPATCH_QUEUE = "remote-tasks.dispatch";
/** Queue that runs one task run. */
export const RUN_QUEUE = "remote-tasks.run";
/** Queue that clears old results and runs. */
const CLEANUP_QUEUE = "remote-tasks.cleanup";

/** Tries per run before it is reported as failed. */
export const RUN_ATTEMPTS = 3;
/** Most tasks started per dispatch. */
const DISPATCH_BATCH = 200;
/** How often this node says its runner is alive. */
const HEARTBEAT_MS = 60_000;

/** Refusals that mean the owner changed the task: its key is destroyed. */
const DESTROYS_KEY = new Set([
  "task_off",
  "task_gone",
  "scope_changed",
  "wrong_runner",
  "key_refused",
  "unsupported_job",
]);

/** What the worker needs. */
export interface TaskRunnerParts {
  db: Database;
  queue: JobQueue;
  settings: Settings;
  entitlements: Entitlements;
  keys: Keys;
  remoteTasks: RemoteTasks;
  runnerKeys: RunnerKeys;
  binary: RunnerBinary;
  tokens: JobTokens;
  webhooks: Webhooks;
  logger: Logger;
  /** Where runner processes reach this server's API. */
  apiUrl: string;
}

/**
 * The task-runner role (plan §12, §15): starts runs when they're due, with the jitter the schedule
 * gave them, and runs each one as a `cilica-task-runner` process. A run happens on the server
 * only: computers skip tasks the server runs, and each scheduled time becomes at most one run.
 * Failures are retried; what a run produced, or a code saying why it couldn't run, waits for the
 * owner's devices. The AI the run uses goes through the gateway as the owner, metered like any
 * of their requests.
 */
export class TaskRunnerWorker {
  private readonly node = `${hostname()}:${process.pid}`;
  private running = 0;
  private timer: Timer | undefined;

  constructor(private readonly parts: TaskRunnerParts) {}

  /** Registers the queues and schedules, checks the runner binary, and keeps a heartbeat. */
  async register(): Promise<void> {
    const { queue, settings } = this.parts;
    queue.register(
      DISPATCH_QUEUE,
      () => this.dispatch().then(() => undefined),
      { concurrency: 1 },
    );
    queue.register<{ runId: string }>(
      RUN_QUEUE,
      (job, signal) => this.attempt(job, signal),
      {
        concurrency: () => settings.get("remoteTasks.concurrency"),
        leaseMs: 2 * 60_000,
      },
    );
    queue.register(CLEANUP_QUEUE, () => this.cleanup(), { concurrency: 1 });
    await queue.schedule(DISPATCH_QUEUE, "* * * * *", DISPATCH_QUEUE);
    await queue.schedule(CLEANUP_QUEUE, "37 * * * *", CLEANUP_QUEUE);
    await this.heartbeat();
    this.timer = setInterval(
      () => void this.heartbeat().catch(() => undefined),
      HEARTBEAT_MS,
    );
  }

  /** Stops the heartbeat and says this node is gone. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.parts.db.primary
      .delete(runnerNode)
      .where(eq(runnerNode.id, this.node))
      .catch(() => undefined);
  }

  /** Checks the runner binary, makes the runner key the first time, and records how it went. */
  async heartbeat(): Promise<void> {
    const { binary, runnerKeys, db, logger } = this.parts;
    const health = await binary.health();
    if (health.ok) await runnerKeys.ensure(binary);
    else
      logger.warn("the task runner isn't working", { problem: health.problem });
    const values = {
      version: health.ok ? health.version : null,
      problem: health.ok ? null : health.problem,
      running: this.running,
      seenAt: new Date(),
    };
    await db.primary
      .insert(runnerNode)
      .values({ id: this.node, ...values })
      .onConflictDoUpdate({ target: runnerNode.id, set: values });
  }

  // ---------- Dispatch ---------- //

  /**
   * Starts every task that is due: a run and its job for the scheduled time, and the next time
   * worked out with fresh jitter. A task whose key can't be used is skipped and marked, so its
   * owner's devices see why. Returns how many runs were started.
   */
  async dispatch(now = new Date()): Promise<number> {
    const { remoteTasks, entitlements } = this.parts;
    let started = 0;
    // Each owner's plan, once per dispatch
    const features = new Map<
      string,
      Promise<Record<string, boolean | undefined>>
    >();
    const plans = (userId: string) => {
      if (!features.has(userId))
        features.set(
          userId,
          entitlements.forUser(userId).then((e) => e.features),
        );
      return features.get(userId)!;
    };
    await this.parts.db.sql.begin(async (tx) => {
      // Due tasks, locked so no other node starts them too
      const due = await tx`
        SELECT t.id, t.user_id, t.schedule, t.time_zone, t.next_run_at, t.last_scheduled_at, t.key_epoch, t.reason,
               s.epoch AS space_epoch, k.retired_at,
               EXISTS (SELECT 1 FROM remote_task_run r WHERE r.task_id = t.id AND r.status IN ('queued', 'running')) AS busy
        FROM remote_task t
        LEFT JOIN space s ON s.owner_id = t.user_id AND s.kind = 'personal'
        LEFT JOIN runner_key k ON k.id = t.runner_key_id
        WHERE t.next_run_at <= ${now}
        ORDER BY t.next_run_at
        LIMIT ${DISPATCH_BATCH}
        FOR UPDATE OF t SKIP LOCKED`;

      for (const task of due) {
        // The next time, from now: runs missed while the server was down aren't made up
        const scheduledFor = new Date(task.next_run_at);
        const schedule = (
          typeof task.schedule === "string"
            ? JSON.parse(task.schedule)
            : task.schedule
        ) as RemoteSchedule;
        const lastScheduled = task.last_scheduled_at
          ? new Date(task.last_scheduled_at)
          : null;
        // A plan without server runs pauses the task, keeping its key; one that has them again
        // clears the pause by itself
        const entitled = includesServerRuns(await plans(task.user_id));
        const stored =
          task.reason === "plan_lapsed" && entitled ? null : task.reason;
        const reason =
          (!entitled ? "plan_lapsed" : stored) ??
          (task.retired_at
            ? "runner_key_changed"
            : task.key_epoch < (task.space_epoch ?? 0)
              ? "space_key_rotated"
              : null);
        const anchor = reason ? lastScheduled : scheduledFor;
        const next = remoteTasks.scheduler.jitter(
          remoteTasks.scheduler.next(schedule, task.time_zone, now, anchor),
        );
        if (reason) {
          await tx`UPDATE remote_task SET next_run_at = ${next}, reason = ${reason} WHERE id = ${task.id}`;
          continue;
        }

        // A run still in progress (Run now, or a slow one) takes this turn too
        if (task.busy) {
          await tx`UPDATE remote_task SET next_run_at = ${next}, reason = NULL WHERE id = ${task.id}`;
          continue;
        }

        // One run per scheduled time, even if two dispatchers raced
        const runId = Bun.randomUUIDv7();
        await tx`
          INSERT INTO remote_task_run (id, task_id, user_id, status, scheduled_for)
          VALUES (${runId}, ${task.id}, ${task.user_id}, 'queued', ${scheduledFor})`;
        await tx`
          INSERT INTO job (id, queue, payload, run_at, dedupe_key, fairness_key, max_attempts)
          VALUES (${Bun.randomUUIDv7()}, ${RUN_QUEUE}, ${{ runId }}, ${now}, ${`${task.id}:${scheduledFor.toISOString()}`}, ${task.user_id}, ${RUN_ATTEMPTS})
          ON CONFLICT (queue, dedupe_key) DO NOTHING`;
        await tx`UPDATE remote_task SET next_run_at = ${next}, last_scheduled_at = ${scheduledFor}, reason = NULL WHERE id = ${task.id}`;
        started++;
      }
    });
    return started;
  }

  // ---------- Running ---------- //

  /**
   * One try at a run. On the last try, an error the run didn't expect finishes it `failed`
   * (`server_error`), so it never stays queued and blocks its task.
   */
  async attempt(
    job: Job<{ runId: string }>,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.run(job, signal);
    } catch (error) {
      if (job.attempt < RUN_ATTEMPTS) throw error;
      this.parts.logger.warn("task run failed on the server", {
        runId: job.payload.runId,
        error,
      });
      const [run] = await this.parts.db.primary
        .select()
        .from(remoteTaskRun)
        .where(eq(remoteTaskRun.id, job.payload.runId));
      if (run && ["queued", "running"].includes(run.status))
        await this.finish(run, "failed", "server_error");
    }
  }

  /** Runs one task run in a runner process and records its outcome. Throws to retry. */
  async run(job: Job<{ runId: string }>, signal: AbortSignal): Promise<void> {
    const {
      db,
      remoteTasks,
      entitlements,
      runnerKeys,
      settings,
      tokens,
      binary,
      keys,
      logger,
    } = this.parts;
    const runId = job.payload.runId;
    const [run] = await db.primary
      .select()
      .from(remoteTaskRun)
      .where(eq(remoteTaskRun.id, runId));
    if (!run || !["queued", "running"].includes(run.status)) return;

    // The task must still be there, in the plan, and sealed to the runner's current key
    const task = await remoteTasks.row(run.taskId);
    if (!task) return this.finish(run, "failed", "task_gone");
    const { features } = await entitlements.forUser(run.userId);
    if (!includesServerRuns(features)) {
      // The plan lapsed after the run was queued: pause, keep the key, and drop the run quietly
      await db.primary
        .update(remoteTask)
        .set({ reason: "plan_lapsed" })
        .where(eq(remoteTask.id, task.id));
      await db.primary
        .delete(remoteTaskRun)
        .where(eq(remoteTaskRun.id, run.id));
      return;
    }
    const runner = await runnerKeys.active();
    if (!runner || runner.id !== task.runnerKeyId) {
      await db.primary
        .update(remoteTask)
        .set({ reason: "runner_key_changed" })
        .where(eq(remoteTask.id, task.id));
      return this.finish(run, "failed", "runner_key_changed");
    }
    const personal = await remoteTasks.personalSpace(run.userId);
    if (!personal) return this.finish(run, "failed", "key_refused");

    // Running, with a token that ends shortly after the run must
    const maxMs = (await settings.get("remoteTasks.maxRunMinutes")) * 60_000;
    await db.primary
      .update(remoteTaskRun)
      .set({ status: "running", startedAt: new Date(), attempts: job.attempt })
      .where(eq(remoteTaskRun.id, runId));
    const token = tokens.issue({
      userId: run.userId,
      runId,
      taskId: task.id,
      runnerId: runner.id,
      expiresAt: Date.now() + maxMs + 60_000,
    });
    const input = {
      v: 1,
      server: this.parts.apiUrl,
      token,
      runId,
      taskId: task.id,
      accountId: run.userId,
      spaceId: personal.id,
      runner: {
        id: runner.id,
        keyId: runner.keyId,
        identity: await runnerKeys.secret(runner.id),
      },
      sealedKey: await remoteTasks.sealedKey(task.id, task.sealedKey),
      scopeTag: Buffer.from(task.scopeTag).toString("base64url"),
      directory: keyDirectoryJson(await keys.status(run.userId)),
      model: task.model,
    };

    // The runner process does the work
    let output: RunnerOutput;
    this.running++;
    try {
      output = await binary.run(input, maxMs, signal);
    } catch (error) {
      if (error instanceof RunnerUnavailable && error.message === "timed_out")
        return this.finish(run, "failed", "timed_out");
      output = {
        outcome: "retry",
        code: "runner_unavailable",
        envelope: null,
        epoch: null,
      };
    } finally {
      this.running--;
    }
    logger.info("task run ended", {
      runId,
      outcome: output.outcome,
      code: output.code,
    });

    // What it produced, why it couldn't run, or another try
    switch (output.outcome) {
      case "succeeded":
      case "failed":
        return this.finish(
          run,
          output.outcome,
          output.outcome === "failed" ? (output.code ?? "task_failed") : null,
          output.envelope,
        );
      case "refused": {
        const code = output.code ?? "key_refused";
        if (code === "key_outdated")
          await db.primary
            .update(remoteTask)
            .set({ reason: "space_key_rotated" })
            .where(eq(remoteTask.id, task.id));
        else if (DESTROYS_KEY.has(code))
          await db.primary.delete(remoteTask).where(eq(remoteTask.id, task.id));
        return this.finish(run, "failed", code);
      }
      case "retry":
        if (job.attempt >= RUN_ATTEMPTS)
          return this.finish(
            run,
            "failed",
            output.code ?? "runner_unavailable",
          );
        await db.primary
          .update(remoteTaskRun)
          .set({ status: "queued" })
          .where(eq(remoteTaskRun.id, runId));
        throw new Error(
          `the task runner asked to try again (${output.code ?? "unknown"})`,
        );
    }
  }

  /** Records how a run ended, keeps its result for the owner, and tells subscribed services about failures. */
  private async finish(
    run: typeof remoteTaskRun.$inferSelect,
    status: "succeeded" | "failed",
    code: string | null,
    envelope?: string | null,
  ): Promise<void> {
    await this.parts.db.primary
      .update(remoteTaskRun)
      .set({
        status,
        errorCode: code,
        finishedAt: new Date(),
        startedAt: sql`coalesce(${remoteTaskRun.startedAt}, now())`,
        envelope: envelope
          ? new Uint8Array(Buffer.from(envelope, "base64url"))
          : null,
      })
      .where(eq(remoteTaskRun.id, run.id));
    if (status === "failed")
      await this.parts.webhooks.emit("remote_task.run_failed", {
        accountId: run.userId,
        taskId: run.taskId,
        runId: run.id,
        code,
      });
  }

  // ---------- Housekeeping ---------- //

  /** Drops results nobody collected in time, old run history, and nodes that went quiet. */
  async cleanup(now = Date.now()): Promise<void> {
    const { db } = this.parts;
    await db.primary
      .update(remoteTaskRun)
      .set({ envelope: null, deliveredAt: new Date(now) })
      .where(
        and(
          isNull(remoteTaskRun.deliveredAt),
          inArray(remoteTaskRun.status, ["succeeded", "failed"]),
          lt(remoteTaskRun.finishedAt, new Date(now - RESULT_TTL_MS)),
        ),
      );
    await db.primary
      .delete(remoteTaskRun)
      .where(lt(remoteTaskRun.createdAt, new Date(now - RUN_HISTORY_MS)));
    await db.primary
      .delete(runnerNode)
      .where(sql`${runnerNode.seenAt} < now() - interval '1 day'`);
  }
}
