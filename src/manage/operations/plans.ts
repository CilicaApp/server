import { z } from "zod";
import {
  entitlementInputSchema,
  featuresSchema,
  planInputSchema,
  quotasSchema,
} from "../../plans/plan-admin.ts";
import { operation } from "../operation.ts";

const idParams = z.object({ id: z.string().min(1) });

/** Plans and entitlements (plan §10). Plans are data; entitlements give them to people and teams. */
export const planOperations = [
  operation({
    id: "plans.list",
    method: "GET",
    path: "/plans",
    summary: "Every plan and add-on, archived ones last.",
    scope: "plans:read",
    handler: async ({ services }) => ({
      plans: await services.planAdmin.list(),
    }),
  }),

  operation({
    id: "plans.create",
    method: "POST",
    path: "/plans",
    summary: "Create a plan or add-on. Leave a quota out for unlimited.",
    scope: "plans:write",
    status: 201,
    body: planInputSchema,
    handler: ({ services, input, actor }) =>
      services.planAdmin.create(input.body, actor),
  }),

  operation({
    id: "plans.update",
    method: "PATCH",
    path: "/plans/:id",
    summary: "Change a plan. Everyone on it gets the change at once.",
    scope: "plans:write",
    params: idParams,
    body: z
      .object({
        name: z.string().trim().min(1).max(60),
        description: z.string().trim().max(400),
        features: featuresSchema,
        quotas: quotasSchema,
      })
      .partial(),
    handler: ({ services, input, actor }) =>
      services.planAdmin.update(input.params.id, input.body, actor),
  }),

  operation({
    id: "plans.setDefault",
    method: "POST",
    path: "/plans/:id/default",
    summary: "Make this the plan for accounts without an entitlement.",
    scope: "plans:write",
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.planAdmin.setDefault(input.params.id, actor);
    },
  }),

  operation({
    id: "plans.archive",
    method: "POST",
    path: "/plans/:id/archive",
    summary:
      "Archive a plan. Its grants stop counting and those accounts fall back to their other plans or the default.",
    scope: "plans:write",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.planAdmin.archive(input.params.id, actor);
    },
  }),

  operation({
    id: "entitlements.list",
    method: "GET",
    path: "/entitlements",
    summary:
      "Entitlements granted to one account or organisation, and what it can use as a result.",
    scope: "entitlements:read",
    query: z.object({
      subjectType: z.enum(["user", "organization"]),
      subjectId: z.string().min(1),
    }),
    handler: async ({ services, input }) => ({
      entitlements: await services.planAdmin.entitlementsFor(
        input.query.subjectType,
        input.query.subjectId,
      ),
      effective:
        input.query.subjectType === "user"
          ? await services.entitlements.forUser(input.query.subjectId)
          : undefined,
    }),
  }),

  operation({
    id: "entitlements.grant",
    method: "PUT",
    path: "/entitlements",
    summary:
      "Grant a plan, or update the existing grant of the same plan. A billing service calls this each period to move validUntil forward.",
    scope: "entitlements:write",
    body: entitlementInputSchema,
    handler: async ({ services, input, actor }) =>
      services.planAdmin.grant(input.body, actor),
  }),

  operation({
    id: "entitlements.revoke",
    method: "DELETE",
    path: "/entitlements/:id",
    summary: "Remove a grant.",
    scope: "entitlements:write",
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.planAdmin.revoke(input.params.id, actor);
    },
  }),
];
