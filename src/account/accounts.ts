import { and, count, desc, eq, ilike, isNull, lt, or } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import { type AdminRole, asProvisioning, type Auth } from "../auth/auth.ts";
import type { Database } from "../db/database.ts";
import { device, session, user } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";

/** What's needed to create an account on someone's behalf. */
export interface ProvisionInput {
  email: string;
  name: string;
  /** Set only for first-run setup. Everyone else chooses their own through the emailed link. */
  password?: string;
  role?: AdminRole | "user";
  /** Email a sign-in link so the person can get in and set things up. Default true. */
  sendSignInLink?: boolean;
}

/**
 * Account administration shared by first-run setup, the admin dashboard and the management API
 * (plan §13, §14). Every action here is audited.
 *
 * Nothing here can read or reset a person's encryption keys: those only exist on their devices.
 * A provisioned account has no keys until the person signs in and their device creates them.
 */
export class Accounts {
  constructor(
    private readonly db: Database,
    private readonly auth: Auth,
    private readonly audit: AuditLog,
  ) {}

  /** Creates an account, bypassing the public sign-up policy. Throws 409 if the email is taken. */
  async provision(input: ProvisionInput, actor: Actor) {
    const ctx = await this.auth.$context;
    const email = input.email.trim().toLowerCase();

    // Refuse duplicates with a clear message (admins and services may know which emails exist)
    if (await ctx.internalAdapter.findUserByEmail(email)) {
      throw HttpError.conflict(
        "An account with this email already exists.",
        "email_taken",
      );
    }

    // Create the person, with a password only when one is given (first-run setup)
    const created = await asProvisioning(async () => {
      const person = await ctx.internalAdapter.createUser(
        {
          email,
          name: input.name.trim(),
          emailVerified: input.password !== undefined,
          role: input.role ?? "user",
        },
        { method: "admin" },
      );
      if (input.password) {
        await ctx.internalAdapter.linkAccount({
          userId: person.id,
          providerId: "credential",
          accountId: person.id,
          password: await ctx.password.hash(input.password),
        });
      }
      return person;
    });

    // Record it, then email the sign-in link
    await this.audit.record(actor, {
      action: "account.create",
      targetType: "user",
      targetId: created.id,
      after: { email, role: input.role ?? "user" },
    });
    if (input.sendSignInLink !== false && !input.password) {
      await this.auth.api.signInMagicLink({
        body: { email, callbackURL: "/welcome" },
        headers: new Headers(),
      });
    }
    return created;
  }

  /** Suspends an account and signs it out everywhere. Its data stays until someone deletes it. */
  async suspend(userId: string, reason: string, actor: Actor): Promise<void> {
    // Mark suspended first, so no new session can start while old ones are ended
    await this.db.primary.transaction(async (tx) => {
      const [updated] = await tx
        .update(user)
        .set({ banned: true, banReason: reason })
        .where(eq(user.id, userId))
        .returning({ id: user.id });
      if (!updated)
        throw HttpError.notFound("There's no account with that id.");
      await this.audit.record(
        actor,
        {
          action: "account.suspend",
          targetType: "user",
          targetId: userId,
          after: { reason },
        },
        tx,
      );
    });
    await this.endSessions(userId);
  }

  /** Lifts a suspension. */
  async restore(userId: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [updated] = await tx
        .update(user)
        .set({ banned: false, banReason: null, banExpires: null })
        .where(eq(user.id, userId))
        .returning({ id: user.id });
      if (!updated)
        throw HttpError.notFound("There's no account with that id.");
      await this.audit.record(
        actor,
        { action: "account.restore", targetType: "user", targetId: userId },
        tx,
      );
    });
  }

  /** Signs an account out of every device by ending all its sessions. */
  async signOutEverywhere(userId: string, actor: Actor): Promise<void> {
    await this.endSessions(userId);
    await this.audit.record(actor, {
      action: "account.sign_out_everywhere",
      targetType: "user",
      targetId: userId,
    });
  }

  /** Ends every session through Better Auth, so cached copies in secondary storage go too. */
  private async endSessions(userId: string): Promise<void> {
    const ctx = await this.auth.$context;
    await ctx.internalAdapter.deleteUserSessions(userId);
  }

  // ---------- Reading ---------- //

  /** Accounts matching an email or name fragment, newest first, cursor-paginated by id. */
  async list(query: {
    search?: string;
    role?: string;
    suspended?: boolean;
    before?: string;
    limit?: number;
  }) {
    // Build the filters from whichever fields were given
    const filters = [];
    if (query.search) {
      const pattern = `%${query.search.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;
      filters.push(or(ilike(user.email, pattern), ilike(user.name, pattern)));
    }
    if (query.role) filters.push(eq(user.role, query.role));
    if (query.suspended !== undefined)
      filters.push(eq(user.banned, query.suspended));
    if (query.before) filters.push(lt(user.id, query.before));

    const limit = Math.min(query.limit ?? 50, 200);
    const rows = await this.db.reader
      .select({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        emailVerified: user.emailVerified,
        suspended: user.banned,
        twoFactorEnabled: user.twoFactorEnabled,
        createdAt: user.createdAt,
      })
      .from(user)
      .where(and(...filters))
      .orderBy(desc(user.id))
      .limit(limit + 1);
    return {
      accounts: rows.slice(0, limit),
      next: rows.length > limit ? rows[limit - 1]!.id : null,
    };
  }

  /** One account with its device and session counts. Never content: the server has none. */
  async detail(userId: string) {
    const [row] = await this.db.reader
      .select()
      .from(user)
      .where(eq(user.id, userId));
    if (!row) throw HttpError.notFound("There's no account with that id.");
    const [devices] = await this.db.reader
      .select({ count: count() })
      .from(device)
      .where(and(eq(device.userId, userId), isNull(device.revokedAt)));
    const [sessions] = await this.db.reader
      .select({ count: count() })
      .from(session)
      .where(eq(session.userId, userId));
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role ?? "user",
      emailVerified: row.emailVerified,
      twoFactorEnabled: row.twoFactorEnabled ?? false,
      suspended: row.banned ?? false,
      suspendedReason: row.banReason,
      createdAt: row.createdAt,
      devices: devices?.count ?? 0,
      sessions: sessions?.count ?? 0,
    };
  }

  /** Changes an account's name or server role. Role changes end the person's sessions. */
  async update(
    userId: string,
    input: { name?: string; role?: AdminRole | "user" },
    actor: Actor,
  ): Promise<void> {
    const before = await this.detail(userId);
    await this.db.primary.transaction(async (tx) => {
      await tx
        .update(user)
        .set({ name: input.name, role: input.role })
        .where(eq(user.id, userId));
      await this.audit.record(
        actor,
        {
          action: "account.update",
          targetType: "user",
          targetId: userId,
          before: { name: before.name, role: before.role },
          after: input,
        },
        tx,
      );
    });
    if (input.role && input.role !== before.role)
      await this.endSessions(userId);
  }
}
