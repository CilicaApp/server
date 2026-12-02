import { z } from "zod";
import { operation } from "../operation.ts";

const idParams = z.object({ id: z.string().min(1) });

/** Organisations for teams (plan §13, §14). */
export const organizationOperations = [
  operation({
    id: "organizations.list",
    method: "GET",
    path: "/organizations",
    summary: "List organisations, newest first.",
    scope: "organizations:read",
    query: z.object({
      before: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    handler: ({ services, input }) => services.organizations.list(input.query),
  }),

  operation({
    id: "organizations.create",
    method: "POST",
    path: "/organizations",
    summary:
      "Create an organisation with its first owner. Give it a plan with PUT /entitlements.",
    scope: "organizations:write",
    status: 201,
    body: z.object({
      name: z.string().trim().min(1).max(120),
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/),
      ownerId: z.string().min(1),
    }),
    handler: ({ services, input, actor }) =>
      services.organizations.create(input.body, actor),
  }),

  operation({
    id: "organizations.get",
    method: "GET",
    path: "/organizations/:id",
    summary: "One organisation with its members and plan.",
    scope: "organizations:read",
    params: idParams,
    handler: async ({ services, input }) => ({
      ...(await services.organizations.detail(input.params.id)),
      entitlements: await services.entitlements.forOrganization(
        input.params.id,
      ),
    }),
  }),

  operation({
    id: "organizations.addMember",
    method: "POST",
    path: "/organizations/:id/members",
    summary: "Add someone, within the plan's seats.",
    scope: "organizations:write",
    params: idParams,
    body: z.object({
      userId: z.string().min(1),
      role: z.enum(["owner", "admin", "member"]).default("member"),
    }),
    handler: async ({ services, input, actor }) => {
      await services.organizations.addMember(
        input.params.id,
        input.body,
        actor,
      );
      services.webEditor.forget(input.body.userId);
      await services.realtime.entitlementsChanged(input.body.userId);
      await services.webhooks.emit("organization.member_added", {
        organizationId: input.params.id,
        accountId: input.body.userId,
      });
    },
  }),

  operation({
    id: "organizations.removeMember",
    method: "DELETE",
    path: "/organizations/:id/members/:userId",
    summary: "Remove someone. They keep their account and their own plan.",
    scope: "organizations:write",
    params: z.object({ id: z.string().min(1), userId: z.string().min(1) }),
    handler: async ({ services, input, actor }) => {
      await services.organizations.removeMember(
        input.params.id,
        input.params.userId,
        actor,
      );
      services.webEditor.forget(input.params.userId);
      await services.realtime.entitlementsChanged(input.params.userId);
      await services.webhooks.emit("organization.member_removed", {
        organizationId: input.params.id,
        accountId: input.params.userId,
      });
    },
  }),

  operation({
    id: "organizations.delete",
    method: "DELETE",
    path: "/organizations/:id",
    summary:
      "Delete an organisation. Members keep their accounts and their own plans.",
    scope: "organizations:write",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor }) => {
      const members = await services.organizations.remove(
        input.params.id,
        actor,
      );
      for (const userId of members) {
        services.webEditor.forget(userId);
        await services.realtime.entitlementsChanged(userId);
      }
    },
  }),
];
