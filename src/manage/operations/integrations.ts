import { z } from "zod";
import { EVENTS } from "../../webhooks/webhooks.ts";
import { operation } from "../operation.ts";
import { HttpError } from "../../http/errors.ts";
import { SCOPES } from "../scopes.ts";

const idParams = z.object({ id: z.string().min(1) });

/** Service accounts, API keys and webhooks (plan §14). */
export const integrationOperations = [
  operation({
    id: "serviceAccounts.list",
    method: "GET",
    path: "/service-accounts",
    summary:
      "Service accounts and their keys. Key secrets are never shown again after they're made.",
    scope: "service-accounts:manage",
    handler: async ({ services }) => ({
      serviceAccounts: await services.apiKeys.list(),
    }),
  }),

  operation({
    id: "serviceAccounts.create",
    method: "POST",
    path: "/service-accounts",
    summary: "Create a service account for another system to use this API.",
    scope: "service-accounts:manage",
    status: 201,
    body: z.object({
      name: z.string().trim().min(1).max(80),
      description: z.string().trim().max(400).optional(),
    }),
    handler: ({ services, input, actor }) =>
      services.apiKeys.createServiceAccount(input.body, actor),
  }),

  operation({
    id: "serviceAccounts.disable",
    method: "POST",
    path: "/service-accounts/:id/disable",
    summary: "Disable a service account. Its keys stop working at once.",
    scope: "service-accounts:manage",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.apiKeys.disableServiceAccount(input.params.id, actor);
    },
  }),

  operation({
    id: "apiKeys.create",
    method: "POST",
    path: "/service-accounts/:id/keys",
    summary:
      "Make an API key. The key and its signing secret are shown only in this response. To rotate, make a new key, switch to it, then revoke the old one.",
    scope: "service-accounts:manage",
    status: 201,
    destructive: true,
    params: idParams,
    body: z.object({
      scopes: z.array(z.enum(SCOPES)).min(1),
      allowedIps: z.array(z.string().max(64)).max(50).default([]),
      requireSignature: z.boolean().default(false),
      expiresAt: z.iso.datetime().optional(),
    }),
    handler: ({ services, input, actor, scopes }) => {
      // A key never gets more than its maker holds, or an admin could mint admins:manage
      const beyond = input.body.scopes.filter((scope) => !scopes.has(scope));
      if (beyond.length > 0)
        throw HttpError.forbidden(
          `You can't give a key permissions you don't have: ${beyond.join(", ")}.`,
        );
      return services.apiKeys.createKey(
        input.params.id,
        {
          ...input.body,
          expiresAt: input.body.expiresAt
            ? new Date(input.body.expiresAt)
            : undefined,
        },
        actor,
      );
    },
  }),

  operation({
    id: "apiKeys.revoke",
    method: "DELETE",
    path: "/api-keys/:id",
    summary: "Revoke an API key.",
    scope: "service-accounts:manage",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.apiKeys.revokeKey(input.params.id, actor);
    },
  }),

  operation({
    id: "webhooks.list",
    method: "GET",
    path: "/webhooks",
    summary:
      "Webhook endpoints. Signing secrets are only shown when made or rotated.",
    scope: "webhooks:manage",
    handler: async ({ services }) => ({
      webhooks: await services.webhooks.list(),
      events: EVENTS,
    }),
  }),

  operation({
    id: "webhooks.create",
    method: "POST",
    path: "/webhooks",
    summary:
      "Add an endpoint. Deliveries are signed in the Standard Webhooks format with the secret in this response.",
    scope: "webhooks:manage",
    status: 201,
    body: z.object({
      url: z.url(),
      events: z.array(z.enum(EVENTS)).min(1),
      description: z.string().trim().max(400).optional(),
    }),
    handler: ({ services, input, actor }) =>
      services.webhooks.create(input.body, actor),
  }),

  operation({
    id: "webhooks.update",
    method: "PATCH",
    path: "/webhooks/:id",
    summary:
      "Change an endpoint's address, events or description, or turn it off and on.",
    scope: "webhooks:manage",
    params: idParams,
    body: z
      .object({
        url: z.url(),
        events: z.array(z.enum(EVENTS)).min(1),
        description: z.string().trim().max(400),
        enabled: z.boolean(),
      })
      .partial(),
    handler: async ({ services, input, actor }) => {
      await services.webhooks.update(input.params.id, input.body, actor);
    },
  }),

  operation({
    id: "webhooks.rotateSecret",
    method: "POST",
    path: "/webhooks/:id/rotate-secret",
    summary:
      "Replace an endpoint's signing secret. Deliveries switch to it at once.",
    scope: "webhooks:manage",
    destructive: true,
    params: idParams,
    handler: ({ services, input, actor }) =>
      services.webhooks.rotateSecret(input.params.id, actor),
  }),

  operation({
    id: "webhooks.delete",
    method: "DELETE",
    path: "/webhooks/:id",
    summary: "Remove an endpoint and its delivery history.",
    scope: "webhooks:manage",
    destructive: true,
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.webhooks.remove(input.params.id, actor);
    },
  }),

  operation({
    id: "webhooks.deliveries",
    method: "GET",
    path: "/webhooks/:id/deliveries",
    summary: "Recent deliveries to an endpoint, newest first.",
    scope: "webhooks:manage",
    params: idParams,
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    handler: async ({ services, input }) => ({
      deliveries: await services.webhooks.deliveries(
        input.params.id,
        input.query.limit,
      ),
    }),
  }),

  operation({
    id: "webhooks.replay",
    method: "POST",
    path: "/webhook-deliveries/:id/replay",
    summary: "Send a delivery again.",
    scope: "webhooks:manage",
    params: idParams,
    handler: async ({ services, input, actor }) => {
      await services.webhooks.replay(input.params.id, actor);
    },
  }),
];
