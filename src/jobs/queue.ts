import type { SQL } from "bun";
import type { Logger } from "../logger.ts";

// ---------- Types ---------- //

/** A claimed job as a handler sees it. */
export interface Job<Payload = unknown> {
  id: string;
  queue: string;
  payload: Payload;
  /** 1 on the first try, counting up on each retry. */
  attempt: number;
}

/** Does the work for one job. Throwing schedules a retry with backoff, or fails the job for good. */
export type JobHandler<Payload = unknown> = (
  job: Job<Payload>,
  signal: AbortSignal,
) => Promise<void>;

/** Options when adding a job. */
export interface EnqueueOptions {
  /** Earliest time the job may run. Defaults to now. */
  runAt?: Date;
  /** When set, a second job with the same queue and key is silently dropped while the first exists. */
  dedupeKey?: string;
  /** Usually an account id. Claiming spreads work across keys so one account can't starve others. */
  fairnessKey?: string;
  maxAttempts?: number;
}

/** How a queue's jobs are processed on this node. */
export interface WorkerOptions {
  /**
   * Jobs from this queue run at most this many at a time on this node. A function is read before
   * each claim, so a setting can change it while the server runs.
   */
  concurrency?: number | (() => number | Promise<number>);
  /** How long a claim lasts before another worker may take the job over. Renewed while running. */
  leaseMs?: number;
}

/** Internal per-queue registration. */
interface Registration {
  handler: JobHandler;
  concurrency: number | (() => number | Promise<number>);
  leaseMs: number;
  running: number;
}

/** Ceiling on retry backoff. */
const MAX_BACKOFF_MS = 60 * 60 * 1000;

/** How often idle queues poll for due jobs. Busy queues re-poll immediately. */
const IDLE_POLL_MS = 1000;

/** How often this node checks recurring schedules. */
const SCHEDULE_TICK_MS = 15_000;

// ---------- JobQueue ---------- //

/**
 * A Postgres-backed job queue: durable jobs, delayed jobs, retries with exponential backoff,
 * leases so a crashed worker's jobs get picked up again, de-duplication, per-account fairness and
 * cron schedules. It replaces an external queue so self-hosters need nothing but Postgres.
 *
 * Any node can enqueue. Only nodes running the `worker` role call `start()` and process jobs.
 * Claims use `FOR UPDATE SKIP LOCKED`, so many workers share queues without contention.
 */
export class JobQueue {
  private readonly registrations = new Map<string, Registration>();
  private readonly workerId = `${process.pid}-${Bun.randomUUIDv7().slice(-8)}`;
  private readonly controller = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();
  private timers: Timer[] = [];

  constructor(
    private readonly sql: SQL,
    private readonly logger: Logger,
  ) {}

  /** Adds a job. Returns its id, or `undefined` when a duplicate was dropped. */
  async enqueue(
    queue: string,
    payload: unknown,
    options: EnqueueOptions = {},
  ): Promise<string | undefined> {
    const rows = await this.sql`
      INSERT INTO job (id, queue, payload, run_at, dedupe_key, fairness_key, max_attempts)
      VALUES (${Bun.randomUUIDv7()}, ${queue}, ${payload as object}, ${options.runAt ?? new Date()},
              ${options.dedupeKey ?? null}, ${options.fairnessKey ?? null}, ${options.maxAttempts ?? 5})
      ON CONFLICT (queue, dedupe_key) DO NOTHING
      RETURNING id`;
    return rows[0]?.id;
  }

  /** Registers the handler for a queue. Call before `start()`. */
  register<Payload>(
    queue: string,
    handler: JobHandler<Payload>,
    options: WorkerOptions = {},
  ): void {
    this.registrations.set(queue, {
      handler: handler as JobHandler,
      concurrency: options.concurrency ?? 4,
      leaseMs: options.leaseMs ?? 60_000,
      running: 0,
    });
  }

  /**
   * Creates or updates a recurring schedule that enqueues a job on `queue` whenever `cron` fires.
   * Safe to call from every node on every start: an unchanged schedule keeps its next run time.
   */
  async schedule(
    name: string,
    cron: string,
    queue: string,
    payload: unknown = {},
  ): Promise<void> {
    // Validate the expression and work out the first run
    const next = Bun.cron.parse(cron);
    if (!next)
      throw new Error(
        `The schedule "${name}" has a cron expression that never fires: ${cron}`,
      );

    // Insert, or update only if the expression or target changed
    await this.sql`
      INSERT INTO schedule (name, cron, queue, payload, next_run_at)
      VALUES (${name}, ${cron}, ${queue}, ${payload as object}, ${next})
      ON CONFLICT (name) DO UPDATE
        SET cron = EXCLUDED.cron, queue = EXCLUDED.queue, payload = EXCLUDED.payload,
            next_run_at = CASE WHEN schedule.cron = EXCLUDED.cron THEN schedule.next_run_at ELSE EXCLUDED.next_run_at END`;
  }

  /** Starts processing every registered queue and the schedule ticker on this node. */
  start(): void {
    // One poller per queue
    for (const [queue, registration] of this.registrations) {
      const loop = async () => {
        if (this.controller.signal.aborted) return;
        const claimed = await this.poll(queue, registration).catch((error) => {
          this.logger.error("job poll failed", { queue, error });
          return 0;
        });
        // Poll again at once while there's a backlog, otherwise wait
        this.timers.push(setTimeout(loop, claimed > 0 ? 0 : IDLE_POLL_MS));
      };
      void loop();
    }

    // Recurring schedules
    const tick = async () => {
      await this.fireSchedules().catch((error) =>
        this.logger.error("schedule tick failed", { error }),
      );
    };
    void tick();
    this.timers.push(setInterval(tick, SCHEDULE_TICK_MS));
    this.logger.info("job worker started", {
      queues: [...this.registrations.keys()],
    });
  }

  /** Stops claiming new jobs and waits (up to `timeoutMs`) for running ones to finish. */
  async stop(timeoutMs = 30_000): Promise<void> {
    // Stop timers and tell handlers to wrap up
    this.controller.abort();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];

    // Let running jobs finish; unfinished ones are retried elsewhere when their lease lapses
    await Promise.race([
      Promise.allSettled([...this.inFlight]),
      Bun.sleep(timeoutMs),
    ]);
  }

  // ---------- Claiming and running ---------- //

  /** Claims up to the free concurrency for one queue and starts running them. Returns how many. */
  private async poll(
    queue: string,
    registration: Registration,
  ): Promise<number> {
    const limit =
      typeof registration.concurrency === "function"
        ? await registration.concurrency()
        : registration.concurrency;
    const free = limit - registration.running;
    if (free <= 0) return 0;

    // Take at most one due job per fairness key in this round, oldest first, skipping locked rows
    const leaseMs = registration.leaseMs;
    const jobs = await this.sql`
      WITH due AS (
        SELECT id, row_number() OVER (PARTITION BY coalesce(fairness_key, id::text) ORDER BY run_at) AS rank
        FROM job
        WHERE queue = ${queue} AND run_at <= now() AND (locked_until IS NULL OR locked_until < now())
        ORDER BY run_at
        LIMIT 500
      ), picked AS (
        SELECT job.id FROM job JOIN due ON due.id = job.id
        -- Repeat the "still free" check here: after waiting on a row lock, Postgres re-checks
        -- only this query's own conditions, so without them two workers could claim one job
        WHERE due.rank = 1 AND job.run_at <= now() AND (job.locked_until IS NULL OR job.locked_until < now())
        ORDER BY job.run_at
        LIMIT ${free}
        FOR UPDATE OF job SKIP LOCKED
      )
      UPDATE job SET locked_until = now() + make_interval(secs => ${leaseMs / 1000}),
                     locked_by = ${this.workerId}, attempts = attempts + 1
      FROM picked WHERE job.id = picked.id
      RETURNING job.id, job.queue, job.payload, job.attempts, job.max_attempts`;

    // Run each claimed job without blocking the poller
    for (const row of jobs) {
      const run = this.run(row, registration).finally(() =>
        this.inFlight.delete(run),
      );
      this.inFlight.add(run);
    }
    return jobs.length;
  }

  /** Runs one claimed job, renewing its lease while it works, then completes or fails it. */
  private async run(
    row: {
      id: string;
      queue: string;
      payload: unknown;
      attempts: number;
      max_attempts: number;
    },
    registration: Registration,
  ): Promise<void> {
    registration.running++;

    // Renew the lease at half its length so a long job isn't taken over
    const renew = setInterval(() => {
      void this.sql`
        UPDATE job SET locked_until = now() + make_interval(secs => ${registration.leaseMs / 1000})
        WHERE id = ${row.id} AND locked_by = ${this.workerId}`.catch(
        () => undefined,
      );
    }, registration.leaseMs / 2);

    try {
      // Hand the job to its handler
      await registration.handler(
        {
          id: row.id,
          queue: row.queue,
          payload: row.payload,
          attempt: row.attempts,
        },
        this.controller.signal,
      );
      await this
        .sql`DELETE FROM job WHERE id = ${row.id} AND locked_by = ${this.workerId}`;
    } catch (error) {
      await this.fail(row, error);
    } finally {
      clearInterval(renew);
      registration.running--;
    }
  }

  /** Schedules a retry with exponential backoff and jitter, or moves the job to `failed_job`. */
  private async fail(
    row: {
      id: string;
      queue: string;
      payload: unknown;
      attempts: number;
      max_attempts: number;
    },
    error: unknown,
  ): Promise<void> {
    // Keep a short, log-safe description of what went wrong
    const message = (
      error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    ).slice(0, 500);
    this.logger.warn("job failed", {
      queue: row.queue,
      jobId: row.id,
      attempt: row.attempts,
      error: message,
    });

    // Out of attempts: archive it for the dashboard
    if (row.attempts >= row.max_attempts) {
      await this.sql.begin(async (tx) => {
        await tx`
          INSERT INTO failed_job (id, queue, payload, attempts, last_error)
          VALUES (${row.id}, ${row.queue}, ${row.payload as object}, ${row.attempts}, ${message})`;
        await tx`DELETE FROM job WHERE id = ${row.id}`;
      });
      return;
    }

    // Otherwise release the lease and try again later
    const backoff =
      Math.min(MAX_BACKOFF_MS, 2 ** row.attempts * 1000) *
      (0.5 + Math.random() / 2);
    await this.sql`
      UPDATE job SET locked_until = NULL, locked_by = NULL, last_error = ${message},
                     run_at = now() + make_interval(secs => ${backoff / 1000})
      WHERE id = ${row.id} AND locked_by = ${this.workerId}`;
  }

  // ---------- Schedules ---------- //

  /** Enqueues a job for every schedule that's due and moves it to its next run time. */
  private async fireSchedules(): Promise<void> {
    await this.sql.begin(async (tx) => {
      // Lock due schedules so only one node fires each
      const due = await tx`
        SELECT name, cron, queue, payload, next_run_at FROM schedule
        WHERE next_run_at <= now() FOR UPDATE SKIP LOCKED`;

      for (const row of due) {
        // One job per fire time, even if two nodes race
        const firedAt = new Date(row.next_run_at).toISOString();
        await tx`
          INSERT INTO job (id, queue, payload, dedupe_key)
          VALUES (${Bun.randomUUIDv7()}, ${row.queue}, ${row.payload}, ${`schedule:${row.name}:${firedAt}`})
          ON CONFLICT (queue, dedupe_key) DO NOTHING`;

        // Skip any fire times missed while the server was down
        const next = Bun.cron.parse(row.cron, Date.now());
        await tx`UPDATE schedule SET next_run_at = ${next} WHERE name = ${row.name}`;
      }
    });
  }

  /** Puts a failed job back on its queue, for the dashboard's retry button. */
  async retryFailed(id: string): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const [row] =
        await tx`DELETE FROM failed_job WHERE id = ${id} RETURNING queue, payload`;
      if (!row) return false;
      await tx`INSERT INTO job (id, queue, payload) VALUES (${Bun.randomUUIDv7()}, ${row.queue}, ${row.payload})`;
      return true;
    });
  }
}
