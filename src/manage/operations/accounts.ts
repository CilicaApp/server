import { z } from "zod";
import { ADMIN_ROLES } from "../../auth/auth.ts";
import { operation } from "../operation.ts";

const idParams = z.object({ id: z.string().min(1) });
const roleSchema = z.enum(["user", ...ADMIN_ROLES]);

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
      "Create an account and email the person a sign-in link. Their device creates their keys when they first sign in.",
    scope: "accounts:write",
    status: 201,
    body: z.object({
      email: z.email(),
      name: z.string().trim().min(1).max(120),
      role: roleSchema.optional(),
      sendSignInLink: z.boolean().default(true),
    }),
    handler: async ({ services, input, actor }) => {
      const created = await services.accounts.provision(input.body, actor);
      await services.webhooks.emit("account.created", {
        accountId: created.id,
        email: created.email,
      });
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
    handler: async ({ services, input, actor }) => {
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
    handler: async ({ services, input, actor }) => {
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
    handler: async ({ services, input, actor }) => {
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
    handler: async ({ services, input, actor }) => {
      await services.accounts.signOutEverywhere(input.params.id, actor);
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
    handler: async ({ services, input, actor }) => {
      await services.purge.schedule(input.params.id, actor);
      return { scheduled: true };
    },
  }),

  operation({
    id: "accounts.usage",
    method: "GET",
    path: "/accounts/:id/usage",
    summary:
      "What an account has used: storage now, and metered features this period.",
    scope: "usage:read",
    params: idParams,
    handler: async ({ services, input }) => ({
      storageBytes: await services.sync.storageUsed(input.params.id),
    }),
  }),
];
