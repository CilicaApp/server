import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createdAt } from "./system.ts";

/**
 * Short-lived state between the steps of an OPAQUE password sign-in (`OpaquePasswords`): a login
 * waiting for its finish message (`kind = "login"`, its id is the login id the client holds) or a
 * proof waiting to be exchanged for a session (`kind = "proof"`, its id is the SHA-256 of the proof).
 * Each is taken exactly once. `sealed` is `SecretBox`-sealed JSON, because a login's state would
 * let whoever reads it finish that sign-in. Rows that are never taken are swept once expired.
 */
export const passwordTicket = pgTable(
  "password_ticket",
  {
    id: text().primaryKey(),
    kind: text({ enum: ["login", "proof"] }).notNull(),
    sealed: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [index().on(table.expiresAt)],
);
