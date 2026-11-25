import { and, desc, eq, lt, type SQL } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import { auditEvent } from "../db/schema/index.ts";
import { redact } from "../logger.ts";

/** Who did something: a signed-in admin, a management API service account, or the server itself. */
export interface Actor {
  type: "user" | "service" | "system";
  id?: string;
  ip?: string;
  requestId?: string;
}

/** The server acting on its own (scheduled cleanup, migrations, first-run setup). */
export const SYSTEM: Actor = { type: "system" };

/** One audit entry to record. */
export interface AuditEntry {
  /** Dotted verb, for example `account.suspend` or `setting.update`. */
  action: string;
  targetType?: string;
  targetId?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** Filters for reading the log. */
export interface AuditQuery {
  targetType?: string;
  targetId?: string;
  actorId?: string;
  /** Cursor: return entries older than this id. */
  before?: string;
  limit?: number;
}

/** Fixed, all-zero key: audit values are redacted by name, and emails there are meant to be visible. */
const NO_FINGERPRINT = new Uint8Array(32);

/**
 * The append-only audit log (plan §13). Every admin and management API action is recorded with
 * who, what, when, from where, and the before and after values.
 *
 * Values pass through the same redaction as logs, so secrets never land here. The table refuses
 * updates and deletes at the database level.
 */
export class AuditLog {
  constructor(private readonly db: Database) {}

  /** Records one entry. Call inside the same transaction as the change when there is one. */
  async record(
    actor: Actor,
    entry: AuditEntry,
    db = this.db.primary,
  ): Promise<void> {
    await db.insert(auditEvent).values({
      actorType: actor.type,
      actorId: actor.id,
      ip: actor.ip,
      requestId: actor.requestId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      before: entry.before
        ? (redactAudit(entry.before) as Record<string, unknown>)
        : null,
      after: entry.after
        ? (redactAudit(entry.after) as Record<string, unknown>)
        : null,
    });
  }

  /** Newest first, cursor-paginated. */
  async list(query: AuditQuery = {}) {
    // Build the filter from whichever fields were given
    const filters: SQL[] = [];
    if (query.targetType)
      filters.push(eq(auditEvent.targetType, query.targetType));
    if (query.targetId) filters.push(eq(auditEvent.targetId, query.targetId));
    if (query.actorId) filters.push(eq(auditEvent.actorId, query.actorId));
    if (query.before) filters.push(lt(auditEvent.id, query.before));

    return this.db.reader
      .select()
      .from(auditEvent)
      .where(and(...filters))
      .orderBy(desc(auditEvent.id))
      .limit(Math.min(query.limit ?? 50, 200));
  }
}

/** Redacts secrets but keeps emails readable, since admins need to see whose account changed. */
function redactAudit(value: Record<string, unknown>): unknown {
  const emails: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key.toLowerCase().includes("email")) emails[key] = inner;
    else rest[key] = inner;
  }
  return { ...(redact(rest, NO_FINGERPRINT) as object), ...emails };
}
