import { desc, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { ADMIN_ROLES } from "../../auth/auth.ts";
import { failedJob, serviceAccount, user } from "../../db/schema/index.ts";
import { HttpError } from "../../http/errors.ts";
import { SETTINGS, type SettingKey } from "../../settings/catalog.ts";
import { SettingError } from "../../settings/settings.ts";
import { operation } from "../operation.ts";

/** Settings, the audit log, background jobs and server admins (plan §13). */
export const systemOperations = [
  operation({
    id: "settings.list",
    method: "GET",
    path: "/settings",
    summary:
      "Every runtime setting. Secrets show only whether they're set; settings fixed by an environment variable say which. `webEditorInstalled` says whether the server has a web editor build to serve, which the `webEditor.enabled` setting needs.",
    scope: "settings:read",
    handler: async ({ services }) => ({
      settings: await services.settings.list(),
      webEditorInstalled: await services.webEditor.files.available(),
    }),
  }),

  operation({
    id: "settings.update",
    method: "PUT",
    path: "/settings/:key",
    summary:
      "Change a setting. `email.*` settings also need `admins:manage`: whoever controls email controls password resets.",
    scope: "settings:write",
    params: z.object({
      key: z.enum(Object.keys(SETTINGS) as [SettingKey, ...SettingKey[]]),
    }),
    body: z.object({ value: z.unknown() }),
    handler: async ({ services, input, actor, scopes }) => {
      // Email carries password resets, so changing it is as much as making someone an owner
      if (input.params.key.startsWith("email.") && !scopes.has("admins:manage"))
        throw HttpError.forbidden(
          "Only owners can change email settings, since password resets go out by email.",
        );
      await services.settings
        .set(input.params.key, input.body.value, actor)
        .catch((error) => {
          throw error instanceof SettingError
            ? HttpError.badRequest(error.message, "invalid_setting")
            : error;
        });
    },
  }),

  operation({
    id: "audit.list",
    method: "GET",
    path: "/audit",
    summary:
      "The audit log, newest first, with the email or name of each person and service account it mentions.",
    scope: "audit:read",
    query: z.object({
      targetType: z.string().max(40).optional(),
      targetId: z.string().max(100).optional(),
      actorId: z.string().max(100).optional(),
      before: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    handler: async ({ services, input }) => {
      const events = await services.audit.list(input.query);

      // Names for the people and service accounts in these entries, so they read as sentences
      const ids = (type: string, field: "actor" | "target") => [
        ...new Set(
          events
            .filter((event) =>
              field === "actor"
                ? event.actorType === type
                : event.targetType === type,
            )
            .map((event) =>
              field === "actor" ? event.actorId : event.targetId,
            )
            .filter((id): id is string => !!id),
        ),
      ];
      const personIds = [...ids("user", "actor"), ...ids("user", "target")];
      const serviceIds = [
        ...ids("service", "actor"),
        ...ids("service_account", "target"),
      ];
      const people = personIds.length
        ? await services.db.reader
            .select({ id: user.id, email: user.email })
            .from(user)
            .where(inArray(user.id, personIds))
        : [];
      const serviceAccounts = serviceIds.length
        ? await services.db.reader
            .select({ id: serviceAccount.id, name: serviceAccount.name })
            .from(serviceAccount)
            .where(inArray(serviceAccount.id, serviceIds))
        : [];
      return {
        events,
        names: Object.fromEntries([
          ...people.map((row) => [row.id, row.email]),
          ...serviceAccounts.map((row) => [row.id, row.name]),
        ]) as Record<string, string>,
      };
    },
  }),

  operation({
    id: "jobs.failed",
    method: "GET",
    path: "/jobs/failed",
    summary: "Background jobs that used every attempt.",
    scope: "jobs:read",
    handler: async ({ services }) => ({
      jobs: await services.db.reader
        .select({
          id: failedJob.id,
          queue: failedJob.queue,
          attempts: failedJob.attempts,
          lastError: failedJob.lastError,
          failedAt: failedJob.failedAt,
        })
        .from(failedJob)
        .orderBy(desc(failedJob.failedAt))
        .limit(200),
    }),
  }),

  operation({
    id: "jobs.retry",
    method: "POST",
    path: "/jobs/failed/:id/retry",
    summary: "Put a failed job back on its queue.",
    scope: "jobs:write",
    params: z.object({ id: z.uuid() }),
    handler: async ({ services, input, actor }) => {
      if (!(await services.queue.retryFailed(input.params.id)))
        throw HttpError.notFound("There's no failed job with that id.");
      await services.audit.record(actor, {
        action: "job.retry",
        targetType: "job",
        targetId: input.params.id,
      });
    },
  }),

  operation({
    id: "admins.list",
    method: "GET",
    path: "/admins",
    summary: "Everyone with an admin role on this server.",
    scope: "admins:manage",
    handler: async ({ services }) => ({
      admins: await services.db.reader
        .select({
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          twoFactorEnabled: user.twoFactorEnabled,
        })
        .from(user)
        .where(ne(user.role, "user")),
    }),
  }),

  operation({
    id: "admins.setRole",
    method: "PUT",
    path: "/admins/:id/role",
    summary:
      "Give an account an admin role, or take it away. Their sessions end so the change applies at once.",
    scope: "admins:manage",
    destructive: true,
    params: z.object({ id: z.string().min(1) }),
    body: z.object({ role: z.enum(["user", ...ADMIN_ROLES]) }),
    handler: async ({ services, input, actor }) => {
      // Never leave the server without an owner
      if (input.body.role !== "owner") {
        const owners = await services.accounts.list({
          role: "owner",
          limit: 2,
        });
        if (
          owners.accounts.length === 1 &&
          owners.accounts[0]!.id === input.params.id
        ) {
          throw HttpError.conflict(
            "This is the server's only owner. Make someone else an owner first.",
            "last_owner",
          );
        }
      }
      await services.accounts.update(
        input.params.id,
        { role: input.body.role },
        actor,
      );
    },
  }),
];
