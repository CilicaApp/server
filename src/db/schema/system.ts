import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** New ids are UUIDv7: time-ordered, so inserts stay index-friendly at scale. */
export const id = () =>
  uuid()
    .primaryKey()
    .$defaultFn(() => Bun.randomUUIDv7());

/** Timestamp column with time zone, defaulting to now. */
export const createdAt = () =>
  timestamp({ withTimezone: true }).notNull().defaultNow();

// ---------- Settings ---------- //

/**
 * Runtime settings managed from the admin dashboard or the management API.
 *
 * Plain settings live in `value`. Secret settings (SMTP password, provider API keys) live only in
 * `sealed`, encrypted with the server's `SecretBox` and bound to the setting's key. A setting fixed
 * by an environment variable is never read from here; the dashboard shows it as locked.
 */
export const serverSetting = pgTable("server_setting", {
  key: text().primaryKey(),
  value: jsonb(),
  sealed: text(),
  updatedBy: text(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// ---------- Audit log ---------- //

/**
 * Append-only record of every administrative action, whether it came from the dashboard, the
 * management API or the system itself. A database trigger refuses updates and deletes, so not even
 * a bug in the server can rewrite history; old entries leave only through partition retention.
 *
 * `before` and `after` hold the changed fields with secrets redacted, never content.
 */
export const auditEvent = pgTable(
  "audit_event",
  {
    id: id(),
    at: createdAt(),
    actorType: text({ enum: ["user", "service", "system"] }).notNull(),
    actorId: text(),
    action: text().notNull(),
    targetType: text(),
    targetId: text(),
    ip: text(),
    requestId: text(),
    before: jsonb(),
    after: jsonb(),
  },
  (table) => [
    index().on(table.at),
    index().on(table.targetType, table.targetId, table.at),
    index().on(table.actorType, table.actorId, table.at),
  ],
);

// ---------- Jobs ---------- //

/**
 * The background job queue. Workers claim due jobs with `FOR UPDATE SKIP LOCKED`, so any number
 * of workers can pull from it without stepping on each other.
 *
 * `lockedUntil` is a lease: a worker that dies mid-job loses the lease and another worker picks
 * the job up. `dedupeKey` makes enqueueing idempotent for jobs that must exist at most once
 * (for example one compaction per document). `fairnessKey` (usually an account id) lets the
 * claimer spread work across accounts so one busy account can't starve the rest.
 */
export const job = pgTable(
  "job",
  {
    id: id(),
    queue: text().notNull(),
    payload: jsonb().notNull().default({}),
    runAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    attempts: integer().notNull().default(0),
    maxAttempts: integer().notNull().default(5),
    lockedUntil: timestamp({ withTimezone: true }),
    lockedBy: text(),
    lastError: text(),
    dedupeKey: text(),
    fairnessKey: text(),
    createdAt: createdAt(),
  },
  (table) => [
    index().on(table.queue, table.runAt),
    uniqueIndex().on(table.queue, table.dedupeKey),
  ],
);

/** Jobs that used every attempt, kept for the dashboard's Jobs page to inspect and retry. */
export const failedJob = pgTable(
  "failed_job",
  {
    id: uuid().primaryKey(),
    queue: text().notNull(),
    payload: jsonb().notNull(),
    attempts: integer().notNull(),
    lastError: text(),
    failedAt: createdAt(),
  },
  (table) => [index().on(table.queue, table.failedAt)],
);

/** Recurring schedules (cron expressions) that enqueue jobs. Claimed by one worker per tick. */
export const schedule = pgTable("schedule", {
  name: text().primaryKey(),
  cron: text().notNull(),
  queue: text().notNull(),
  payload: jsonb().notNull().default({}),
  nextRunAt: timestamp({ withTimezone: true }).notNull(),
});

// ---------- Web editor ---------- //

/**
 * The web editor this server installed from the app's GitHub releases (`WebEditorUpdates`), one
 * row with id `current`. The archive itself is in blob storage under `web-editor/<sha256>`, where
 * every node finds it; nodes serve the version this row names.
 *
 * `task` is a claim held while one node installs or checks, so two never do it at once (a claim
 * older than ten minutes is taken over). `result` is the last attempt's outcome, with a message for
 * the admin when it failed.
 */
export const webEditorInstall = pgTable("web_editor_install", {
  id: text().primaryKey(),
  version: text(),
  sha256: text(),
  size: integer(),
  installedAt: timestamp({ withTimezone: true }),
  checkedAt: timestamp({ withTimezone: true }),
  latestVersion: text(),
  task: text({ enum: ["install", "check"] }),
  taskId: text(),
  taskStartedAt: timestamp({ withTimezone: true }),
  result: jsonb(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
