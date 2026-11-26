import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { user } from "./auth.ts";
import { createdAt, id } from "./system.ts";

// ---------- AI providers ---------- //

/** The upstream APIs the AI gateway can relay to. Mirrors the app's `ProviderKind`. */
export const AI_PROVIDER_KINDS = [
  "anthropic",
  "openai_compat",
  "ollama",
] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

/**
 * An upstream model provider for the AI gateway (plan §11), set up by the server's admin. The API
 * key is sealed with the server's `SecretBox`, bound to the provider's id, and never returned.
 */
export const aiProvider = pgTable("ai_provider", {
  id: id(),
  kind: text({ enum: AI_PROVIDER_KINDS }).notNull(),
  name: text().notNull(),
  /** Anthropic: the API root. OpenAI-compatible and Ollama: the root that ends in `/v1`. */
  baseUrl: text().notNull(),
  /** Sealed; empty for providers that need no key, such as a local Ollama. */
  apiKey: text(),
  enabled: boolean().notNull().default(true),
  createdAt: createdAt(),
});

/**
 * A model people can use through the gateway. `id` is the public model id clients send; the
 * gateway swaps it for `upstreamModel` before relaying. Credits per million tokens price each
 * request against the account's `aiCreditsPerMonth`.
 */
export const aiModel = pgTable(
  "ai_model",
  {
    id: text().primaryKey(),
    providerId: uuid()
      .notNull()
      .references(() => aiProvider.id, { onDelete: "cascade" }),
    upstreamModel: text().notNull(),
    displayName: text().notNull(),
    inputCreditsPerMTok: integer().notNull().default(0),
    outputCreditsPerMTok: integer().notNull().default(0),
    contextWindow: integer(),
    enabled: boolean().notNull().default(true),
    sortOrder: integer().notNull().default(0),
  },
  (table) => [index().on(table.providerId)],
);

// ---------- Transcription providers ---------- //

/** Cloud transcription services the relay can use. Mirrors the app's cloud `SttEngine`s. */
export const TRANSCRIPTION_PROVIDER_KINDS = [
  "soniox",
  "deepgram",
  "assemblyai",
  "openai",
  "openai_compat",
] as const;
export type TranscriptionProviderKind =
  (typeof TRANSCRIPTION_PROVIDER_KINDS)[number];

/**
 * A transcription service for the relay (plan §11). Exactly one enabled provider is the default,
 * and that's the one people's audio goes to. The key is sealed like an AI provider's.
 */
export const transcriptionProvider = pgTable(
  "transcription_provider",
  {
    id: id(),
    kind: text({ enum: TRANSCRIPTION_PROVIDER_KINDS }).notNull(),
    name: text().notNull(),
    /** Empty uses the service's standard address. Required for OpenAI-compatible services. */
    baseUrl: text(),
    apiKey: text(),
    /** Empty lets the client choose (streaming) or uses the service's default. */
    model: text(),
    enabled: boolean().notNull().default(true),
    isDefault: boolean().notNull().default(false),
    /** Credits charged per hour of audio, recorded with usage for billing. Empty records none. */
    creditsPerHour: integer(),
    /** Streams this server keeps open at once, kept below the provider's own limit. Empty is no cap. */
    maxConcurrent: integer(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("transcription_provider_single_default")
      .on(table.isDefault)
      .where(sql`${table.isDefault}`),
  ],
);

// ---------- Metering ---------- //

/** Metered features. */
export const METERED_FEATURES = ["ai", "transcription"] as const;
export type MeteredFeature = (typeof METERED_FEATURES)[number];

/**
 * The metering ledger (plan §10): one row per AI request or transcription stream or file. It
 * holds what was used and what it cost, never content. Range-partitioned by month in the
 * migration; housekeeping creates partitions ahead of time.
 */
export const usageEvent = pgTable(
  "usage_event",
  {
    id: uuid()
      .notNull()
      .$defaultFn(() => Bun.randomUUIDv7()),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    feature: text({ enum: METERED_FEATURES }).notNull(),
    /** The public model id for AI, the provider id for transcription. */
    resource: text().notNull(),
    /** Tokens (input and output) for AI, seconds of audio for transcription. */
    units: bigint({ mode: "number" }).notNull(),
    credits: bigint({ mode: "number" }).notNull(),
    at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.id, table.at] }),
    index().on(table.userId, table.feature, table.at),
  ],
);

/**
 * Usage thresholds already announced, so `usage.threshold_reached` goes out once per account,
 * feature, period and threshold even when requests race.
 */
export const usageThreshold = pgTable(
  "usage_threshold",
  {
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    feature: text({ enum: METERED_FEATURES }).notNull(),
    /** Calendar month in UTC, as `2026-11`. */
    period: text().notNull(),
    /** Percent of the quota: 80 or 100. */
    percent: smallint().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.feature, table.period, table.percent],
    }),
  ],
);
