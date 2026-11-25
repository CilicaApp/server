import { eq } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import { type AdminRole, asProvisioning, type Auth } from "../auth/auth.ts";
import type { Database } from "../db/database.ts";
import { user } from "../db/schema/index.ts";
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
}
