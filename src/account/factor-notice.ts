import { and, desc, eq } from "drizzle-orm";
import type { AuditLog } from "../audit/audit-log.ts";
import { ADMIN_ROLES } from "../auth/roles.ts";
import type { Database } from "../db/database.ts";
import { lockFor } from "../db/locks.ts";
import { auditEvent, passkey, user } from "../db/schema/index.ts";
import type { EmailOutbox } from "../email/outbox.ts";
import type { EmailTemplates } from "../email/templates.ts";

/** The audit action a notice is recorded as, which also tells later notices what was covered. */
const NOTICE = "admin.sign_in_factor_added";

/** A way to sign in beyond a password. */
export type SignInFactor = "passkey" | "two-factor";

/**
 * Tells an admin by email when their account gets its first passkey or turns two-factor on, and
 * audits it. The dashboard needs a session that signed in with one of these, so someone holding
 * only an admin's password (a reset through the mailbox, a guess) would add one first. People who
 * aren't admins get no email: for them a new factor opens nothing more.
 */
export class FactorNotice {
  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
    private readonly outbox: EmailOutbox,
    private readonly templates: EmailTemplates,
    private readonly publicUrl: URL,
  ) {}

  /**
   * Notes that `factor` was just added to the account, emailing and auditing when it's a first.
   * A passkey is a first unless a passkey that an earlier notice listed is still on the account,
   * decided under a per-account lock: registering two at once still sends one email, and removing
   * them all makes the next one a first again.
   */
  async added(userId: string, factor: SignInFactor): Promise<void> {
    // Admins only
    const [person] = await this.db.primary
      .select({ email: user.email, role: user.role })
      .from(user)
      .where(eq(user.id, userId));
    if (!person || !ADMIN_ROLES.includes(person.role as never)) return;

    await this.db.primary.transaction(async (tx) => {
      // One notice decision at a time per account
      await lockFor(tx, `factor-notice:${userId}`);

      // A passkey is covered when one the last notice listed is still there
      let passkeyIds: string[] | undefined;
      if (factor === "passkey") {
        passkeyIds = (
          await tx
            .select({ id: passkey.id })
            .from(passkey)
            .where(eq(passkey.userId, userId))
        ).map((row) => row.id);
        const notices = await tx
          .select({ after: auditEvent.after })
          .from(auditEvent)
          .where(
            and(
              eq(auditEvent.targetType, "user"),
              eq(auditEvent.targetId, userId),
              eq(auditEvent.action, NOTICE),
            ),
          )
          .orderBy(desc(auditEvent.at));
        const last = notices
          .map((row) => noticeOf(row.after))
          .find((notice) => notice.factor === "passkey");
        const listed = new Set(last?.covers ?? []);
        if (passkeyIds.length === 0 || passkeyIds.some((id) => listed.has(id)))
          return;
      }

      // Keep a record, then tell them in case it wasn't them. A notice that can't be queued
      // undoes the record, so the next factor tries again
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: NOTICE,
          targetType: "user",
          targetId: userId,
          // The passkeys this notice covers, by id (named so log redaction, which hides `key`, keeps it)
          after: { factor, ...(passkeyIds ? { covers: passkeyIds } : {}) },
        },
        tx,
      );
      await this.outbox.send(
        await this.templates.signInFactorAdded(
          person.email,
          factor,
          new Date(),
          new URL("/forgot-password", this.publicUrl).toString(),
        ),
      );
    });
  }
}

/**
 * What an earlier notice recorded. Audit values may come back as JSON text rather than an object,
 * so either is read.
 */
function noticeOf(after: unknown): { factor?: string; covers?: string[] } {
  const value = typeof after === "string" ? JSON.parse(after) : after;
  return (value ?? {}) as { factor?: string; covers?: string[] };
}
