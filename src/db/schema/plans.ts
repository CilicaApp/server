import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt } from "./system.ts";

/** Feature switches a plan can turn on. Mirrors `FeatureName` in capabilities, except the server-level `passkeyUnlock`. */
export type PlanFeatures = Partial<
  Record<
    | "sync"
    | "backup"
    | "webEditor"
    | "sharing"
    | "linkSharing"
    | "collaboration"
    | "transcription"
    | "ai"
    | "remoteTasks",
    boolean
  >
>;

/** Quotas a plan grants. A missing quota means unlimited. */
export interface PlanQuotas {
  storageBytes?: number;
  transcriptionSecondsPerMonth?: number;
  aiCreditsPerMonth?: number;
  seats?: number;
  remoteTasks?: number;
}

/**
 * A named bundle of features and quotas (plan §10). Plans are data, defined in the dashboard or
 * through the management API, never rules in code. Exactly one plan is the default, which every
 * account without an entitlement gets.
 */
export const plan = pgTable("plan", {
  id: text().primaryKey(),
  name: text().notNull(),
  description: text().notNull().default(""),
  features: jsonb().$type<PlanFeatures>().notNull().default({}),
  quotas: jsonb().$type<PlanQuotas>().notNull().default({}),
  /** Add-ons stack on top of a base plan instead of replacing it. */
  addon: boolean().notNull().default(false),
  isDefault: boolean().notNull().default(false),
  archivedAt: timestamp({ withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Gives a person or an organisation a plan, with optional overrides, a valid-until date and a
 * grace period. Whoever sets it (an admin, or a service such as a billing service) keeps
 * `validUntil` current; when it passes, the account falls into grace, then back to the default plan.
 */
export const entitlement = pgTable(
  "entitlement",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    subjectType: text({ enum: ["user", "organization"] }).notNull(),
    subjectId: text().notNull(),
    planId: text()
      .notNull()
      .references(() => plan.id),
    overrides: jsonb()
      .$type<{ features?: PlanFeatures; quotas?: PlanQuotas }>()
      .notNull()
      .default({}),
    validUntil: timestamp({ withTimezone: true }),
    graceDays: integer().notNull().default(14),
    /** Who set it: `admin:<userId>` or `service:<serviceAccountId>`. */
    source: text().notNull(),
    /** The setter's own reference, such as a billing subscription id. Opaque to the server. */
    externalRef: text(),
    createdAt: createdAt(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex().on(table.subjectType, table.subjectId, table.planId),
    index().on(table.validUntil),
  ],
);
