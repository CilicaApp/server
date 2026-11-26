import { and, count, gte, isNull, lt, sql } from "drizzle-orm";
import {
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  SERVER_VERSION,
} from "../capabilities/capabilities.ts";
import { MIGRATION_FILES } from "../db/migrations.gen.ts";
import {
  device,
  failedJob,
  job,
  organization,
  schedule,
  spaceSync,
  usageEvent,
  user,
  webhookDelivery,
} from "../db/schema/index.ts";
import type { Services } from "../services.ts";
import type { UsagePeriod } from "../usage/metering.ts";

// ---------- Types ---------- //

/** The words the dashboard uses for a service's state (design system: Health). */
export type HealthStatus = "healthy" | "degraded" | "down" | "not_set_up";

/** One service in the health row. `measure` is one short figure, shown in mono. */
export interface ServiceHealth {
  service:
    | "api"
    | "realtime"
    | "workers"
    | "database"
    | "storage"
    | "transcription"
    | "ai";
  status: HealthStatus;
  measure: string;
}

// ---------- Constants ---------- //

/** How long a due job can wait before the workers count as falling behind. */
const OVERDUE_MS = 2 * 60 * 1000;

/** Weeks of sign-ups the overview charts. */
const SIGN_UP_WEEKS = 12;

/** One week in milliseconds. */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** When this process started, for System's uptime. */
const STARTED_AT = Date.now();

// ---------- Insights ---------- //

/**
 * What the dashboard's Overview, System, Usage and Jobs pages show about the server as a whole
 * (plan §13). Only counts, sizes and timings: nothing here reads content, keys or secrets.
 *
 * Queries stay cheap at Cilica Cloud's size: they run on the reader, count over indexed columns
 * (account ids are UUIDv7, so a time range is a primary-key range), and sum one row per space
 * rather than per file.
 */
export class ServerInsights {
  constructor(private readonly services: Services) {}

  /** Health, headline counts, sign-ups by week and what still needs setting up. */
  async overview() {
    const { db, realtime, settings } = this.services;
    const now = Date.now();

    // Database first: its round trip is also the database's health measure
    const started = performance.now();
    const [accounts] = await db.reader.select({ count: count() }).from(user);
    const databaseMs = Math.round(performance.now() - started);

    // Everything else in parallel
    const [
      organizations,
      devices,
      storage,
      signUps,
      jobs,
      failingDeliveries,
      transcription,
      ai,
      emailTransport,
    ] = await Promise.all([
      db.reader.select({ count: count() }).from(organization),
      db.reader
        .select({ count: count() })
        .from(device)
        .where(isNull(device.revokedAt)),
      db.reader
        .select({ bytes: sql<string>`coalesce(sum(${spaceSync.bytes}), 0)` })
        .from(spaceSync),
      this.signUpsByWeek(now),
      this.jobCounts(),
      db.reader
        .select({ count: count() })
        .from(webhookDelivery)
        .where(
          and(
            sql`${webhookDelivery.status} = 'failed'`,
            gte(webhookDelivery.createdAt, new Date(now - 24 * 60 * 60 * 1000)),
          ),
        ),
      this.services.transcriptionProviders.list(),
      this.services.aiProviders.list(),
      settings.get("email.transport"),
    ]);

    // The default transcription provider and the AI models people can use
    const transcriptionDefault = transcription.find(
      (provider) => provider.isDefault && provider.enabled,
    );
    const enabledProviders = new Set(
      ai.providers.filter((p) => p.enabled).map((p) => p.id),
    );
    const aiModels = ai.models.filter(
      (model) => model.enabled && enabledProviders.has(model.providerId),
    ).length;
    const hasRealtime = this.services.config.has("realtime");

    // One cell per service, worst state wins in the dashboard's health pill
    const health: ServiceHealth[] = [
      { service: "api", status: "healthy", measure: uptime(now - STARTED_AT) },
      {
        service: "realtime",
        status: hasRealtime ? "healthy" : "not_set_up",
        measure: hasRealtime
          ? realtime.connectionCount.toLocaleString("en-GB")
          : "Off here",
      },
      {
        service: "workers",
        status: jobs.overdue > 0 ? "degraded" : "healthy",
        measure: `${jobs.due.toLocaleString("en-GB")} queued`,
      },
      { service: "database", status: "healthy", measure: `${databaseMs} ms` },
      {
        service: "storage",
        status: "healthy",
        measure:
          this.services.config.env.CILICA_STORAGE === "s3" ? "S3" : "Disk",
      },
      {
        service: "transcription",
        status: transcriptionDefault ? "healthy" : "not_set_up",
        measure: transcriptionDefault?.name ?? "—",
      },
      {
        service: "ai",
        status: aiModels > 0 ? "healthy" : "not_set_up",
        measure:
          aiModels > 0
            ? `${aiModels} ${aiModels === 1 ? "model" : "models"}`
            : "—",
      },
    ];

    return {
      health,
      counts: {
        accounts: accounts?.count ?? 0,
        organizations: organizations[0]?.count ?? 0,
        devices: devices[0]?.count ?? 0,
      },
      storageBytes: Number(storage[0]?.bytes ?? 0),
      connections: hasRealtime ? realtime.connectionCount : null,
      signUps,
      jobs,
      failingDeliveries: failingDeliveries[0]?.count ?? 0,
      setUp: {
        email: emailTransport !== "log",
        transcription: transcriptionDefault !== undefined,
        ai: aiModels > 0,
      },
    };
  }

  /** Versions, migrations, this node's roles and the licence's people count. */
  async system() {
    const { config, db } = this.services;

    // The database: does it answer, how fast, and has every migration run
    const started = performance.now();
    const ok = await db.ping();
    const databaseMs = Math.round(performance.now() - started);
    const [migrations] = await db.sql<Array<{ applied: number }>>`
      SELECT count(*)::int AS applied FROM drizzle.__drizzle_migrations
    `.catch(() => [{ applied: 0 }]);
    const [people] = await db.reader.select({ count: count() }).from(user);

    return {
      version: SERVER_VERSION,
      protocol: { current: PROTOCOL_VERSION, oldest: MIN_PROTOCOL_VERSION },
      runtime: `Bun ${Bun.version}`,
      node: {
        roles: [...config.roles],
        clustered: config.isClustered,
        replica: config.env.DATABASE_REPLICA_URL !== undefined,
        uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
      },
      database: {
        ok,
        latencyMs: databaseMs,
        migrationsApplied: migrations?.applied ?? 0,
        migrationsKnown: Object.keys(MIGRATION_FILES).filter((name) =>
          name.endsWith(".sql"),
        ).length,
      },
      storage: config.env.CILICA_STORAGE,
      publicUrl: config.publicUrl.origin,
      dashboard:
        config.env.CILICA_ADMIN_PORT !== undefined
          ? {
              port: config.env.CILICA_ADMIN_PORT,
              origin: config.adminOrigin!.origin,
            }
          : { port: config.env.CILICA_PORT, origin: config.publicUrl.origin },
      people: people?.count ?? 0,
    };
  }

  /** AI credits and transcription seconds in one month: by day, and the accounts that used most. */
  async usage(period: UsagePeriod) {
    const { db } = this.services;
    const inPeriod = and(
      gte(usageEvent.at, period.start),
      lt(usageEvent.at, period.end),
    );
    const day = sql<string>`to_char(date_trunc('day', ${usageEvent.at} at time zone 'UTC'), 'YYYY-MM-DD')`;
    const aiCredits = sql<string>`coalesce(sum(${usageEvent.credits}) filter (where ${usageEvent.feature} = 'ai'), 0)`;
    const seconds = sql<string>`coalesce(sum(${usageEvent.units}) filter (where ${usageEvent.feature} = 'transcription'), 0)`;

    // Both reads stay inside one month's partition
    const [days, top] = await Promise.all([
      db.reader
        .select({ day, aiCredits, transcriptionSeconds: seconds })
        .from(usageEvent)
        .where(inPeriod)
        .groupBy(day)
        .orderBy(day),
      db.reader
        .select({
          accountId: usageEvent.userId,
          email: user.email,
          aiCredits,
          transcriptionSeconds: seconds,
        })
        .from(usageEvent)
        .innerJoin(user, sql`${user.id} = ${usageEvent.userId}`)
        .where(inPeriod)
        .groupBy(usageEvent.userId, user.email)
        .orderBy(sql`${aiCredits} + ${seconds} desc`)
        .limit(50),
    ]);

    const numbers = <
      T extends { aiCredits: string; transcriptionSeconds: string },
    >(
      row: T,
    ) => ({
      ...row,
      aiCredits: Number(row.aiCredits),
      transcriptionSeconds: Number(row.transcriptionSeconds),
    });
    return {
      period: {
        key: period.key,
        start: period.start.toISOString(),
        end: period.end.toISOString(),
      },
      days: days.map(numbers),
      accounts: top.map(numbers),
    };
  }

  /** Each queue's due, scheduled, running and failed jobs, and the recurring schedules. */
  async queues() {
    const { db } = this.services;
    const [queues, failed, schedules] = await Promise.all([
      db.reader
        .select({
          queue: job.queue,
          due: sql<number>`count(*) filter (where ${job.runAt} <= now())::int`,
          scheduled: sql<number>`count(*) filter (where ${job.runAt} > now())::int`,
          running: sql<number>`count(*) filter (where ${job.lockedUntil} > now())::int`,
          oldestDueAt: sql<
            string | null
          >`min(${job.runAt}) filter (where ${job.runAt} <= now())`,
        })
        .from(job)
        .groupBy(job.queue)
        .orderBy(job.queue),
      db.reader
        .select({ queue: failedJob.queue, count: count() })
        .from(failedJob)
        .groupBy(failedJob.queue),
      db.reader
        .select({
          name: schedule.name,
          cron: schedule.cron,
          queue: schedule.queue,
          nextRunAt: schedule.nextRunAt,
        })
        .from(schedule)
        .orderBy(schedule.name),
    ]);

    // Every queue that has jobs or failures, in one list
    const names = [
      ...new Set([
        ...queues.map((q) => q.queue),
        ...failed.map((f) => f.queue),
      ]),
    ].sort();
    return {
      queues: names.map((name) => {
        const row = queues.find((q) => q.queue === name);
        return {
          queue: name,
          due: row?.due ?? 0,
          scheduled: row?.scheduled ?? 0,
          running: row?.running ?? 0,
          oldestDueAt: row?.oldestDueAt
            ? new Date(row.oldestDueAt).toISOString()
            : null,
          failed: failed.find((f) => f.queue === name)?.count ?? 0,
        };
      }),
      schedules,
    };
  }

  // ---------- Helpers ---------- //

  /** Sign-ups in each of the last 12 weeks, oldest first; the last week ends now. */
  private async signUpsByWeek(now: number) {
    const bounds = Array.from(
      { length: SIGN_UP_WEEKS + 1 },
      (_, index) => now - (SIGN_UP_WEEKS - index) * WEEK_MS,
    );

    // One range scan over the primary key, split into weeks
    const columns = Object.fromEntries(
      bounds
        .slice(0, -1)
        .map((start, index) => [
          `w${index}`,
          sql<number>`count(*) filter (where ${user.id} >= ${uuidv7Floor(start)} and ${user.id} < ${uuidv7Floor(bounds[index + 1]!)})::int`,
        ]),
    );
    const [row] = await this.services.db.reader
      .select(columns)
      .from(user)
      .where(gte(user.id, uuidv7Floor(bounds[0]!)));
    return bounds.slice(0, -1).map((start, index) => ({
      start: new Date(start).toISOString(),
      count: Number(row?.[`w${index}`] ?? 0),
    }));
  }

  /** Jobs waiting now, waiting too long, and failed for good. */
  private async jobCounts() {
    const { db } = this.services;
    const overdueBefore = new Date(Date.now() - OVERDUE_MS);
    const [[waiting], [failed]] = await Promise.all([
      db.reader
        .select({
          due: sql<number>`count(*) filter (where ${job.runAt} <= now())::int`,
          overdue: sql<number>`count(*) filter (where ${job.runAt} < ${overdueBefore} and (${job.lockedUntil} is null or ${job.lockedUntil} < now()))::int`,
        })
        .from(job),
      db.reader.select({ count: count() }).from(failedJob),
    ]);
    return {
      due: waiting?.due ?? 0,
      overdue: waiting?.overdue ?? 0,
      failed: failed?.count ?? 0,
    };
  }
}

/**
 * The smallest UUIDv7 for a moment: its 48-bit millisecond timestamp, then zeros. Ids are UUIDv7,
 * so comparing against this finds everything created from that moment on.
 */
export function uuidv7Floor(ms: number): string {
  const hex = Math.max(0, Math.floor(ms)).toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-0000-0000-000000000000`;
}

/** A short uptime: "4 min", "3 h", "12 days". */
function uptime(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `up ${Math.max(minutes, 1)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `up ${hours} h`;
  return `up ${Math.floor(hours / 24)} days`;
}
