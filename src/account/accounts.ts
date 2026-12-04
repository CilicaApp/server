import { and, count, desc, eq, ilike, isNull, lt, or } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import {
  type AdminRole,
  asProvisioning,
  type Auth,
  inAuthTransaction,
} from "../auth/auth.ts";
import type { Database } from "../db/database.ts";
import {
  account,
  device,
  member,
  organization,
  passkey,
  passkeyUnlock,
  session,
  twoFactor,
  user,
} from "../db/schema/index.ts";
import type { EmailOutbox } from "../email/outbox.ts";
import type { EmailTemplates } from "../email/templates.ts";
import { HttpError } from "../http/errors.ts";

/** How long the link to choose a password lasts for someone an admin added. */
const INVITE_MS = 7 * 24 * 60 * 60 * 1000;

/** 24 random bytes as base64url, for one-use links. */
function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString(
    "base64url",
  );
}

/** What's needed to create an account on someone's behalf. */
export interface ProvisionInput {
  email: string;
  name: string;
  /**
   * Set only for first-run setup: the OPAQUE registration the setup page made (`OpaquePasswords`),
   * never a password. Everyone else chooses their own through the emailed link.
   */
  password?: string;
  role?: AdminRole | "user";
  /** Email a link to choose a password, so the person can sign in. Default true. */
  sendInvite?: boolean;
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
    private readonly outbox: EmailOutbox,
    private readonly templates: EmailTemplates,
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

    // Create the person (with a password only when one is given, for first-run setup) and record
    // it, together
    const password = input.password
      ? await ctx.password.hash(input.password)
      : undefined;
    const created = await inAuthTransaction(this.auth, this.db, (tx) =>
      asProvisioning(async () => {
        const person = await ctx.internalAdapter.createUser(
          {
            email,
            name: input.name.trim(),
            emailVerified: input.password !== undefined,
            role: input.role ?? "user",
          },
          { method: "admin" },
        );
        if (password) {
          await ctx.internalAdapter.linkAccount({
            userId: person.id,
            providerId: "credential",
            accountId: person.id,
            password,
          });
        }
        await this.audit.record(
          actor,
          {
            action: "account.create",
            targetType: "user",
            targetId: person.id,
            after: { email, role: input.role ?? "user" },
          },
          tx,
        );
        return person;
      }),
    );

    // Then email a link to choose a password
    if (input.sendInvite !== false && !input.password)
      await this.sendInvite(created.id, email);
    return created;
  }

  /**
   * Emails someone an admin added a link to choose their password. It's a password reset link
   * that lasts a week; choosing the password also confirms the email (`onPasswordReset`).
   */
  async sendInvite(userId: string, email: string): Promise<void> {
    const ctx = await this.auth.$context;
    const token = randomToken();
    await ctx.internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: userId,
      expiresAt: new Date(Date.now() + INVITE_MS),
    });
    const url = new URL("/reset-password", ctx.baseURL);
    url.searchParams.set("token", token);
    url.searchParams.set("welcome", "1");
    await this.outbox.send(await this.templates.welcome(email, url.href));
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
    await inAuthTransaction(this.auth, this.db, async (tx) => {
      await this.endSessions(userId);
      await this.audit.record(
        actor,
        {
          action: "account.sign_out_everywhere",
          targetType: "user",
          targetId: userId,
        },
        tx,
      );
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
      filters.push(
        or(
          ilike(user.email, pattern),
          ilike(user.name, pattern),
          eq(user.id, query.search),
        ),
      );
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
        suspendedReason: user.banReason,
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

  /** The id of the account with this email address, ignoring case; undefined when there's none. */
  async idForEmail(email: string): Promise<string | undefined> {
    const [row] = await this.db.primary
      .select({ id: user.id })
      .from(user)
      .where(ilike(user.email, email.trim().replace(/[\\%_]/g, "\\$&")));
    return row?.id;
  }

  /** An account's server role, or undefined when there's no such account. */
  async roleOf(userId: string): Promise<AdminRole | "user" | undefined> {
    const [row] = await this.db.reader
      .select({ role: user.role })
      .from(user)
      .where(eq(user.id, userId));
    return row ? ((row.role ?? "user") as AdminRole | "user") : undefined;
  }

  /**
   * One account with its device and session counts, how it signs in and its organisations. Never
   * content: the server has none.
   */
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
    const [passkeys] = await this.db.reader
      .select({ count: count() })
      .from(passkey)
      .where(eq(passkey.userId, userId));
    const [unlocking] = await this.db.reader
      .select({ count: count() })
      .from(passkeyUnlock)
      .where(eq(passkeyUnlock.userId, userId));
    const [passwords] = await this.db.reader
      .select({ count: count() })
      .from(account)
      .where(
        and(eq(account.userId, userId), eq(account.providerId, "credential")),
      );
    const organizations = await this.db.reader
      .select({
        id: organization.id,
        name: organization.name,
        role: member.role,
      })
      .from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId))
      .where(eq(member.userId, userId));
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
      passkeys: passkeys?.count ?? 0,
      passkeyUnlocks: unlocking?.count ?? 0,
      hasPassword: (passwords?.count ?? 0) > 0,
      organizations,
    };
  }

  /** The account's devices that haven't been removed: names and dates, never their keys. */
  async devices(userId: string) {
    await this.detail(userId);
    return this.db.reader
      .select({
        id: device.id,
        name: device.name,
        platform: device.platform,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
      })
      .from(device)
      .where(and(eq(device.userId, userId), isNull(device.revokedAt)))
      .orderBy(desc(device.lastSeenAt));
  }

  /** The account's sessions: when, from where and with what. Never their tokens. */
  async sessions(userId: string) {
    await this.detail(userId);
    return this.db.reader
      .select({
        id: session.id,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        expiresAt: session.expiresAt,
        ipAddress: session.ipAddress,
        userAgent: session.userAgent,
      })
      .from(session)
      .where(eq(session.userId, userId))
      .orderBy(desc(session.updatedAt))
      .limit(100);
  }

  /**
   * Turns off two-factor sign-in for someone who lost their authenticator. Their passkeys and
   * password stay; they can set two-factor up again from the app.
   */
  async resetTwoFactor(userId: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [updated] = await tx
        .update(user)
        .set({ twoFactorEnabled: false })
        .where(eq(user.id, userId))
        .returning({ id: user.id });
      if (!updated)
        throw HttpError.notFound("There's no account with that id.");
      await tx.delete(twoFactor).where(eq(twoFactor.userId, userId));
      await this.audit.record(
        actor,
        {
          action: "account.reset_two_factor",
          targetType: "user",
          targetId: userId,
        },
        tx,
      );
    });
  }

  /** Emails the address confirmation link again. Refuses when the address is already confirmed. */
  async resendVerification(userId: string, actor: Actor): Promise<void> {
    const person = await this.detail(userId);
    if (person.emailVerified)
      throw HttpError.conflict(
        "This email address is already confirmed, so there's nothing to resend.",
        "already_verified",
      );
    // Recorded first and sent inside the same transaction, so a failed record sends nothing. The
    // email is queued on its own connection, so only a failed commit after it could leave it
    // unrecorded
    await this.db.primary.transaction(async (tx) => {
      await this.audit.record(
        actor,
        {
          action: "account.resend_verification",
          targetType: "user",
          targetId: userId,
        },
        tx,
      );
      await this.auth.api.sendVerificationEmail({
        body: { email: person.email, callbackURL: "/signed-in" },
        headers: new Headers(),
      });
    });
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
