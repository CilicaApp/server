import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth.ts";
import { bytes } from "./keys.ts";
import { createdAt, id } from "./system.ts";

// ---------- Task runner keys ---------- //

/**
 * The task runner's identity (plan §12, crypto.md §9): an X25519 key that task keys are sealed to
 * and an Ed25519 key that signs results. The public halves are published for clients to pin; the
 * secret is sealed with the server's `SecretBox` and only ever opened to hand to a runner process
 * for one job. One key is active; rotating retires it, and every task key sealed to it stops
 * working until its owner hands over a new one.
 */
export const runnerKey = pgTable("runner_key", {
  /** The runner id results are signed as. */
  id: uuid().primaryKey(),
  /** crypto.md §9 runner key id, as 16 hex digits. */
  keyId: text().notNull().unique(),
  encPk: bytes().notNull(),
  signPk: bytes().notNull(),
  /** `sign_seed || enc_secret`, sealed, bound to the runner id. */
  sealedSecret: text().notNull(),
  createdAt: createdAt(),
  retiredAt: timestamp({ withTimezone: true }),
});

/** The schedule a client hands over with a task key. Wall-clock times are in `timeZone`. */
export type RemoteSchedule =
  | { type: "daily"; hour: number; minute: number }
  | { type: "weekly"; weekday: number; hour: number; minute: number }
  | { type: "every_n_days"; days: number; hour: number; minute: number };

/**
 * Why a task doesn't run: its key can't be used any more (`space_key_rotated`,
 * `runner_key_changed`, `refused`), or its owner's plan stopped including server runs
 * (`plan_lapsed`), which keeps the key and clears itself when the plan comes back.
 */
export type RemoteTaskReason =
  "space_key_rotated" | "runner_key_changed" | "refused" | "plan_lapsed";

// ---------- Remote tasks ---------- //

/**
 * A scheduled task the server runs for its owner. The server can't read the task; it holds the
 * task key sealed to the runner (and again under the master key at rest), the schedule the owner
 * told it, and the scope tag the runner checks the task against. Deleting the row destroys the key.
 */
export const remoteTask = pgTable(
  "remote_task",
  {
    /** The task's id in the owner's app. */
    id: uuid().primaryKey(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    runnerKeyId: uuid()
      .notNull()
      .references(() => runnerKey.id),
    /** The HPKE task key (`enc || ciphertext`), sealed again with the `SecretBox`. */
    sealedKey: text().notNull(),
    /** The newest personal space epoch the key holds. */
    keyEpoch: integer().notNull(),
    /** Binds the key to the task's scope; only the runner and the owner can make or check it. */
    scopeTag: bytes().notNull(),
    schedule: jsonb().$type<RemoteSchedule>().notNull(),
    timeZone: text().notNull(),
    /** The gateway model to run with, when the owner chose one. */
    model: text(),
    /** When the dispatcher next starts a run, jitter included. */
    nextRunAt: timestamp({ withTimezone: true }).notNull(),
    /** The scheduled time of the last run, which anchors every-N-days schedules. */
    lastScheduledAt: timestamp({ withTimezone: true }),
    /** Set when the key can't be used; the task waits for its owner. */
    reason: text().$type<RemoteTaskReason>(),
    createdAt: createdAt(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.nextRunAt), index().on(table.userId)],
);

// ---------- Runs ---------- //

/** Where a run is. */
export type RemoteRunStatus = "queued" | "running" | "succeeded" | "failed";

/**
 * One run of a remote task, by metadata, for the owner's devices and the dashboard. The result is
 * an envelope sealed under the owner's personal space key and signed by the runner; it is kept
 * only until one of the owner's devices collects it. Runs outlive their task (until housekeeping
 * removes old ones), so the dashboard can count them.
 */
export const remoteTaskRun = pgTable(
  "remote_task_run",
  {
    id: id(),
    taskId: uuid().notNull(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: text().$type<RemoteRunStatus>().notNull().default("queued"),
    scheduledFor: timestamp({ withTimezone: true }).notNull(),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
    /** A short machine code for a failure or refusal. Never content. */
    errorCode: text(),
    attempts: integer().notNull().default(0),
    /** The sealed result, until a device collects it. */
    envelope: bytes(),
    /** When one of the owner's devices collected the outcome. */
    deliveredAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    index().on(table.userId, table.deliveredAt),
    index().on(table.status, table.createdAt),
    index().on(table.taskId),
  ],
);

// ---------- Runner nodes ---------- //

/**
 * Nodes running the task-runner role, with what their runner binary said at the last check, for
 * the dashboard and the capabilities document. Metadata only.
 */
export const runnerNode = pgTable("runner_node", {
  /** `hostname:pid`. */
  id: text().primaryKey(),
  /** The runner binary's version, or null when it couldn't be started. */
  version: text(),
  /** Why the binary isn't working, for the admin. */
  problem: text(),
  running: integer().notNull().default(0),
  seenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
