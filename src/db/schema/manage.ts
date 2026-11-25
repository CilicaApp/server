import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id } from "./system.ts";

// ---------- Service accounts ---------- //

/**
 * A non-human client of the management API (plan §14), such as Cilica's billing service. It holds
 * one or more API keys, each with its own scopes.
 */
export const serviceAccount = pgTable("service_account", {
  id: id(),
  name: text().notNull(),
  description: text().notNull().default(""),
  createdBy: text(),
  createdAt: createdAt(),
  disabledAt: timestamp({ withTimezone: true }),
});

/**
 * An API key. Only a hash of the secret is stored; the key is shown once when made. Keys that
 * require signed requests also have a signing secret, sealed with the server's `SecretBox` because
 * the server has to recompute signatures.
 */
export const apiKey = pgTable(
  "api_key",
  {
    id: id(),
    serviceAccountId: uuid()
      .notNull()
      .references(() => serviceAccount.id, { onDelete: "cascade" }),
    /** Public part of the key, shown in lists so admins can tell keys apart. */
    prefix: text().notNull().unique(),
    secretHash: text().notNull(),
    scopes: text().array().notNull(),
    /** CIDR ranges the key may be used from. Empty means anywhere. */
    allowedIps: text().array().notNull().default([]),
    requireSignature: boolean().notNull().default(false),
    signingSecret: text(),
    expiresAt: timestamp({ withTimezone: true }),
    lastUsedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (table) => [index().on(table.serviceAccountId)],
);

/**
 * Responses to writes made with an `Idempotency-Key`, so a retried request returns the first
 * result instead of acting twice. Kept for a day.
 */
export const idempotencyRecord = pgTable(
  "idempotency_record",
  {
    actor: text().notNull(),
    key: text().notNull(),
    requestHash: text().notNull(),
    status: integer().notNull(),
    response: jsonb(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.actor, table.key] }),
    index().on(table.createdAt),
  ],
);

// ---------- Webhooks ---------- //

/** Where to send event notifications, and which events. The signing secret is sealed. */
export const webhookEndpoint = pgTable("webhook_endpoint", {
  id: id(),
  url: text().notNull(),
  events: text().array().notNull(),
  description: text().notNull().default(""),
  secret: text().notNull(),
  createdAt: createdAt(),
  disabledAt: timestamp({ withTimezone: true }),
});

/**
 * One event delivered to one endpoint, with its attempts. Payloads hold ids and metadata, never
 * content.
 */
export const webhookDelivery = pgTable(
  "webhook_delivery",
  {
    id: id(),
    endpointId: uuid()
      .notNull()
      .references(() => webhookEndpoint.id, { onDelete: "cascade" }),
    eventId: uuid().notNull(),
    eventType: text().notNull(),
    payload: jsonb().notNull(),
    status: text({ enum: ["pending", "succeeded", "failed"] })
      .notNull()
      .default("pending"),
    attempts: integer().notNull().default(0),
    lastStatus: integer(),
    lastError: text(),
    createdAt: createdAt(),
    deliveredAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    index().on(table.endpointId, table.createdAt),
    index().on(table.status),
  ],
);
