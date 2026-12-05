import { count, eq } from "drizzle-orm";
import type { AuditLog } from "../audit/audit-log.ts";
import { ADMIN_ROLES } from "../auth/roles.ts";
import type { Database } from "../db/database.ts";
import { passkey, user } from "../db/schema/index.ts";
import type { EmailOutbox } from "../email/outbox.ts";
import type { EmailTemplates } from "../email/templates.ts";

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

  /** Notes that `factor` was just added to the account, emailing and auditing when it's a first. */
  async added(userId: string, factor: SignInFactor): Promise<void> {
    // Admins only
    const [person] = await this.db.primary
      .select({ email: user.email, role: user.role })
      .from(user)
      .where(eq(user.id, userId));
    if (!person || !ADMIN_ROLES.includes(person.role as never)) return;

    // Only the first passkey (two-factor is turned on once)
    if (factor === "passkey") {
      const [passkeys] = await this.db.primary
        .select({ count: count() })
        .from(passkey)
        .where(eq(passkey.userId, userId));
      if ((passkeys?.count ?? 0) > 1) return;
    }

    // Tell them, in case it wasn't them, and keep a record
    await this.outbox.send(
      await this.templates.signInFactorAdded(
        person.email,
        factor,
        new Date(),
        new URL("/forgot-password", this.publicUrl).toString(),
      ),
    );
    await this.audit.record(
      { type: "user", id: userId },
      {
        action: "admin.sign_in_factor_added",
        targetType: "user",
        targetId: userId,
        after: { factor },
      },
    );
  }
}
