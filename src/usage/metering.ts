import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import {
  type MeteredFeature,
  usageEvent,
  usageThreshold,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Logger } from "../logger.ts";
import type { Entitlements } from "../plans/entitlements.ts";
import type { Webhooks } from "../webhooks/webhooks.ts";

// ---------- Periods ---------- //

/** A metering period: one calendar month in UTC. */
export interface UsagePeriod {
  /** `2026-11` */
  key: string;
  start: Date;
  end: Date;
}

/** The period containing `at`, or the one named by `key` (`2026-11`). */
export function periodOf(at: Date | string = new Date()): UsagePeriod {
  const [year, month] =
    typeof at === "string"
      ? at.split("-").map(Number)
      : [at.getUTCFullYear(), at.getUTCMonth() + 1];
  const start = new Date(Date.UTC(year!, month! - 1, 1));
  const end = new Date(Date.UTC(year!, month!, 1));
  return { key: start.toISOString().slice(0, 7), start, end };
}

// ---------- Admission ---------- //

/** Percentages of a quota that are announced, and the first one the app warns at. */
const THRESHOLDS = [80, 100] as const;
const WARN_AT = THRESHOLDS[0];

/** How each feature is measured against its quota. */
const QUOTA = {
  ai: { quota: "aiCreditsPerMonth", measure: "credits" },
  transcription: { quota: "transcriptionSecondsPerMonth", measure: "units" },
} as const;

/** Refusal copy per feature: what isn't available, and where to go instead. */
const COPY = {
  ai: {
    name: "AI through this server",
    allowance: "AI allowance",
    elsewhere: "choose another provider in Settings › AI",
  },
  transcription: {
    name: "Cloud transcription through this server",
    allowance: "cloud transcription allowance",
    elsewhere: "choose another engine in Settings › Transcription",
  },
} as const;

/**
 * Permission for one metered request or stream, from `Metering.admit`. Carries what's needed to
 * record the usage afterwards and to warn the person before they reach their limit.
 */
export interface Admission {
  userId: string;
  feature: MeteredFeature;
  period: UsagePeriod;
  /** The monthly quota, or `undefined` when unlimited. */
  quota: number | undefined;
  /** Percent of the quota used so far, when 80 or more. The app shows a gentle warning. */
  warningPercent: number | undefined;
}

/** What one request or stream used. */
export interface UsageRecord {
  /** The public model id for AI, the provider id for transcription. */
  resource: string;
  /** Tokens for AI, seconds for transcription. */
  units: number;
  credits: number;
}

/** What an account used in one period. */
export interface UsageSummary {
  period: { key: string; start: string; end: string };
  aiCredits: number;
  transcriptionSeconds: number;
}

// ---------- Metering ---------- //

/**
 * The metering ledger (plan §10): one row per AI request and per transcription stream or file,
 * holding what was used and what it cost, never content. Quotas are checked against it, the app
 * and the dashboard show it, and a billing service reads it through the management API.
 *
 * A request admitted within quota always completes, even if it crosses the limit (plan §11: never
 * a surprise cutoff in the middle of a reply or a meeting). Only the next request is refused.
 */
export class Metering {
  constructor(
    private readonly db: Database,
    private readonly entitlements: Entitlements,
    private readonly webhooks: Webhooks,
    private readonly logger: Logger,
  ) {}

  /**
   * Checks that the account's plan includes `feature` and that it's still within this month's
   * quota. Throws a 402 the app can show as it is.
   */
  async admit(userId: string, feature: MeteredFeature): Promise<Admission> {
    const period = periodOf();
    const copy = COPY[feature];

    // The plan must include the feature
    const { features, quotas } = await this.entitlements.forUser(userId);
    if (!features[feature])
      throw new HttpError(
        402,
        "not_included",
        `${copy.name} isn't included in your plan. Add it from your account page, or ${copy.elsewhere}.`,
      );

    // And there must be some of this month's allowance left
    const quota = quotas[QUOTA[feature].quota];
    if (quota === undefined)
      return { userId, feature, period, quota, warningPercent: undefined };
    const used = await this.used(userId, feature, period);
    if (used >= quota)
      throw new HttpError(
        402,
        "quota_exceeded",
        `You've used this month's ${copy.allowance}. It renews on ${renewal(period)}. Add more from your account page, or ${copy.elsewhere}.`,
      );
    const percent = Math.floor((used / quota) * 100);
    return {
      userId,
      feature,
      period,
      quota,
      warningPercent: percent >= WARN_AT ? percent : undefined,
    };
  }

  /**
   * Records what an admitted request used, and announces the 80% and 100% thresholds the first
   * time the account crosses them this period. Failures are logged, never thrown: the person
   * already has their reply.
   */
  async record(admission: Admission, usage: UsageRecord): Promise<void> {
    try {
      // Write the ledger row
      await this.db.primary.insert(usageEvent).values({
        userId: admission.userId,
        feature: admission.feature,
        resource: usage.resource,
        units: usage.units,
        credits: usage.credits,
      });
      if (!admission.quota) return;

      // Announce each threshold this request crossed, once, even when requests race
      const amount =
        QUOTA[admission.feature].measure === "credits"
          ? usage.credits
          : usage.units;
      const after = await this.used(
        admission.userId,
        admission.feature,
        admission.period,
      );
      for (const percent of THRESHOLDS) {
        const line = (admission.quota * percent) / 100;
        if (after < line || after - amount >= line) continue;
        await this.announce(admission, percent, after);
      }
    } catch (error) {
      this.logger.error("recording usage failed", {
        feature: admission.feature,
        error,
      });
    }
  }

  /** What an account used in a period (this month by default). */
  async summary(
    userId: string,
    period: UsagePeriod = periodOf(),
  ): Promise<UsageSummary> {
    return {
      period: {
        key: period.key,
        start: period.start.toISOString(),
        end: period.end.toISOString(),
      },
      aiCredits: await this.used(userId, "ai", period),
      transcriptionSeconds: await this.used(userId, "transcription", period),
    };
  }

  // ---------- Partitions ---------- //

  /**
   * Makes sure `usage_event` has a partition for this month and the next `monthsAhead`. Safe to
   * run on any worker at any time.
   */
  async ensurePartitions(monthsAhead = 3): Promise<void> {
    const now = new Date();
    for (let offset = 0; offset <= monthsAhead; offset++) {
      // Partition bounds are generated from numbers only, so the raw SQL is safe
      const period = periodOf(
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset)),
      );
      const [year, month] = period.key.split("-");
      const name = `usage_event_y${year}m${month}`;
      try {
        await this.db.primary.execute(
          sql.raw(
            `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "usage_event" FOR VALUES FROM ('${period.start.toISOString()}') TO ('${period.end.toISOString()}')`,
          ),
        );
      } catch (error) {
        // Rows already in the default partition for this month block it; an operator moves them
        this.logger.warn("couldn't create a usage partition", {
          partition: name,
          error,
        });
      }
    }
  }

  // ---------- Helpers ---------- //

  /** Credits (AI) or seconds (transcription) used in a period. */
  private async used(
    userId: string,
    feature: MeteredFeature,
    period: UsagePeriod,
  ): Promise<number> {
    const column =
      QUOTA[feature].measure === "credits"
        ? usageEvent.credits
        : usageEvent.units;
    const [row] = await this.db.primary
      .select({ total: sql<string>`coalesce(sum(${column}), 0)` })
      .from(usageEvent)
      .where(
        and(
          eq(usageEvent.userId, userId),
          eq(usageEvent.feature, feature),
          gte(usageEvent.at, period.start),
          lt(usageEvent.at, period.end),
        ),
      );
    return Number(row?.total ?? 0);
  }

  /** Sends `usage.threshold_reached` unless it already went out for this period. */
  private async announce(
    admission: Admission,
    percent: number,
    used: number,
  ): Promise<void> {
    const [inserted] = await this.db.primary
      .insert(usageThreshold)
      .values({
        userId: admission.userId,
        feature: admission.feature,
        period: admission.period.key,
        percent,
      })
      .onConflictDoNothing()
      .returning({ percent: usageThreshold.percent });
    if (!inserted) return;
    await this.webhooks.emit("usage.threshold_reached", {
      accountId: admission.userId,
      feature: admission.feature,
      period: admission.period.key,
      percent,
      used,
      quota: admission.quota,
    });
  }
}

/** The day a period's allowance renews, for messages: "1 December". */
function renewal(period: UsagePeriod): string {
  return period.end.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
}
