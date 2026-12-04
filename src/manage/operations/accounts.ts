import { z } from "zod";
import { ADMIN_ROLES } from "../../auth/auth.ts";
import { HttpError } from "../../http/errors.ts";
import type { Services } from "../../services.ts";
import { periodOf } from "../../usage/metering.ts";
import { operation } from "../operation.ts";
import type { Scope } from "../scopes.ts";

const idParams = z.object({ id: z.string().min(1) });
const roleSchema = z.enum(["user", ...ADMIN_ROLES]);

// ---------- Admin accounts ---------- //

/**
 * Admin roles are handed out, and admin accounts changed, only by callers who manage admins.
 * Without this, `accounts:write` alone could make an owner, or suspend, sign out or delete one.
 */
const ADMIN_GUARD = {
  /** Throws unless the caller may give an account `role`. */
  assertMayGrant(scopes: ReadonlySet<Scope>, role: string | undefined): void {
    if (role && role !== "user" && !scopes.has("admins:manage"))
      throw HttpError.forbidden(
        "Giving an account an admin role needs the admins:manage permission.",
      );
  },

  /** Throws unless the caller may change the account `id`, which needs more when it's an admin's. */
  async assertMayChange(
    services: Services,
    scopes: ReadonlySet<Scope>,
    id: string,
  ): Promise<void> {
    if (scopes.has("admins:manage")) return;
    const role = await services.accounts.roleOf(id);
    if (role && role !== "user")
      throw HttpError.forbidden(
        "This account has an admin role, so changing it needs the admins:manage permission.",
      );
  },
};

// ---------- Operations ---------- //

/** Accounts: find, create, change, suspend, sign out and delete (plan §13, §14). */
export const accountOperations = [
  operation({
    id: "accounts.list",
    method: "GET",
    path: "/accounts",
    summary: "List or search accounts, newest first.",
    scope: "accounts:read",
    query: z.object({
      search: z.string().trim().max(200).optional(),
      role: roleSchema.optional(),
      suspended: z.stringbool().optional(),
      before: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    handler: ({ services, input }) => services.accounts.list(input.query),
  }),

  operation({
    id: "accounts.create",
    method: "POST",
    path: "/accounts",
    summary:
      "Create an account and email the person an invite to choose a password (`sendInvite`, default true). Their device creates their keys when they first sign in.",
    scope: "accounts:write",
    status: 201,
    body: z.object({
      email: z.email(),
      name: z.string().trim().min(1).max(120),
      role: roleSchema.optional(),
      sendInvite: z.boolean().default(true),
    }),
    handler: async ({ services, input, actor, scopes }) => {
      ADMIN_GUARD.assertMayGrant(scopes, input.body.role);
      // Better Auth's after-create hook sends account.created, as for every new account
      const created = await services.accounts.provision(input.body, actor);
      return { id: created.id, email: created.email, name: created.name };
    },
  }),

  operation({
    id: "accounts.get",
    method: "GET",
    path: "/accounts/:id",
    summary:
      "One account, with its plan and device count. Content is never included; the server can't read it.",
    scope: "accounts:read",
    params: idParams,
    handler: async ({ services, input }) => ({
      ...(await services.accounts.detail(input.params.id)),
      entitlements: await services.entitlements.forUser(input.params.id),
      storageBytes: await services.sync.storageUsed(input.params.id),
    }),
  }),

  operation({
    id: "accounts.update",
    method: "PATCH",
    path: "/accounts/:id",
    summary: "Change an account's name.",
    scope: "accounts:write",
    params: idParams,
    body: z.object({ name: z.string().trim().min(1).max(120) }),
    handler: async ({ services, input, actor, scopes }) => {
      await ADMIN_GUARD.assertMayChange(services, scopes, input.params.id);
      await services.accounts.update(input.params.id, input.body, actor);
    },
  }),

  operation({
    id: "accounts.suspend",
    method: "POST",
    path: "/accounts/:id/suspend",
    summary: "Suspend an account and sign it out everywhere. Its data stays.",
    scope: "accounts:write",
    params: idParams,
    body: z.object({ reason: z.string().trim().min(1).max(500) }),
    handler: async ({ services, input, actor, scopes }) => {
      await ADMIN_GUARD.assertMayChange(services, scopes, input.params.id);
      await services.accounts.suspend(
        input.params.id,
        input.body.reason,
        actor,
      );
      await services.webhooks.emit("account.suspended", {
        accountId: input.params.id,
      });
    },
  }),

  operation({
    id: "accounts.restore",
    method: "POST",
    path: "/accounts/:id/restore",
    summary: "Lift a suspension.",
    scope: "accounts:write",
    params: idParams,
    handler: async ({ services, input, actor, scopes }) => {
      await ADMIN_GUARD.assertMayChange(services, scopes, input.params.id);
      await services.accounts.restore(input.params.id, actor);
      await services.webhooks.emit("account.restored", {
        accountId: input.params.id,
      });
    },
  }),

  operation({
    id: "accounts.signOut",
    method: "POST",
    path: "/accounts/:id/sign-out",
    summary: "Sign an account out of every device.",
    scope: "accounts:write",
    params: idParams,
    handler: async ({ services, input, actor, scopes }) => {
      await ADMIN_GUARD.assertMayChange(services, scopes, input.params.id);
      await services.accounts.signOutEverywhere(input.params.id, actor);
    },
  }),

  operation({
    id: "accounts.devices",
    method: "GET",
    path: "/accounts/:id/devices",
    summary:
      "An account's devices: names, platforms and when they were last seen. Never their keys.",
    scope: "accounts:read",
    params: idParams,
    handler: async ({ services, input }) => ({
      devices: await services.accounts.devices(input.params.id),
    }),
  }),

  operation({
    id: "accounts.sessions",
    method: "GET",
    path: "/accounts/:id/sessions",
    summary:
      "An account's sessions: when they started, their address and browser or app. Never their tokens.",
    scope: "accounts:read",
    params: idParams,
    handler: async ({ services, input }) => ({
      sessions: await services.accounts.sessions(input.params.id),
    }),
  }),

  operation({
    id: "accounts.resetTwoFactor",
    method: "POST",
    path: "/accounts/:id/reset-two-factor",
    summary:
      "Turn off two-factor sign-in for someone who lost their authenticator. Their passkeys and password stay.",
    scope: "accounts:write",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor, scopes }) => {
      await ADMIN_GUARD.assertMayChange(services, scopes, input.params.id);
      await services.accounts.resetTwoFactor(input.params.id, actor);
    },
  }),

  operation({
    id: "accounts.resendVerification",
    method: "POST",
    path: "/accounts/:id/resend-verification",
    summary: "Email the address confirmation link again.",
    scope: "accounts:write",
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.accounts.resendVerification(input.params.id, actor);
    },
  }),

  operation({
    id: "accounts.export",
    method: "GET",
    path: "/accounts/:id/export",
    summary:
      "Everything the server knows about an account, as metadata: profile, devices, sessions, organisations, plans, usage and its audit history. Content isn't included; the server can't read it.",
    scope: "accounts:read",
    params: idParams,
    handler: async ({ services, input, actor }) => {
      const id = input.params.id;
      const exported = {
        exportedAt: new Date().toISOString(),
        account: await services.accounts.detail(id),
        devices: await services.accounts.devices(id),
        sessions: await services.accounts.sessions(id),
        entitlements: await services.planAdmin.entitlementsFor("user", id),
        storageBytes: await services.sync.storageUsed(id),
        usage: await services.metering.summary(id, periodOf()),
        audit: await services.audit.list({
          targetType: "user",
          targetId: id,
          limit: 200,
        }),
      };
      await services.audit.record(actor, {
        action: "account.export",
        targetType: "user",
        targetId: id,
      });
      return exported;
    },
  }),

  operation({
    id: "accounts.delete",
    method: "DELETE",
    path: "/accounts/:id",
    summary:
      "Delete an account and everything the server holds for it. This can't be undone. Copies on the person's own devices aren't touched.",
    scope: "accounts:write",
    destructive: true,
    status: 202,
    params: idParams,
    handler: async ({ services, input, actor, scopes }) => {
      await ADMIN_GUARD.assertMayChange(services, scopes, input.params.id);
      await services.purge.schedule(input.params.id, actor);
      return { scheduled: true };
    },
  }),

  operation({
    id: "accounts.usage",
    method: "GET",
    path: "/accounts/:id/usage",
    summary:
      "What an account has used: storage now, and AI credits and transcription seconds in a calendar month (UTC), this one by default.",
    scope: "usage:read",
    params: idParams,
    query: z.object({
      period: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "use YYYY-MM")
        .optional(),
    }),
    handler: async ({ services, input }) => ({
      ...(await services.metering.summary(
        input.params.id,
        periodOf(input.query.period),
      )),
      storageBytes: await services.sync.storageUsed(input.params.id),
    }),
  }),
];
