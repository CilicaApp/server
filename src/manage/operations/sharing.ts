import { z } from "zod";
import { operation } from "../operation.ts";

/** A page size for lists. */
const limit = z.coerce.number().int().min(1).max(200).optional();

/**
 * Shared notes and the abuse report queue (plan §13, §16), by metadata only: the server can't
 * read a shared note, so moderation works from who owns it, how many people and links are in it,
 * and what reporters said. A report's key opens the note only when its reporter sent it.
 */
export const sharingOperations = [
  operation({
    id: "sharing.overview",
    method: "GET",
    path: "/sharing",
    summary:
      "How many notes are shared, with how many people, links on, guests editing through links, and reports waiting.",
    scope: "sharing:read",
    handler: async ({ services }) => services.reports.overview(),
  }),

  operation({
    id: "sharing.spaces",
    method: "GET",
    path: "/sharing/spaces",
    summary:
      "Shared notes, newest first: owner, people, stored size, the link that's on and open reports. Never a title or content. Page with `before` (a creation time).",
    scope: "sharing:read",
    query: z.object({
      accountId: z.string().max(100).optional(),
      before: z.iso.datetime().optional(),
      limit,
    }),
    handler: async ({ services, input }) => ({
      spaces: await services.reports.spaces({
        ownerId: input.query.accountId,
        before: input.query.before,
        limit: input.query.limit,
      }),
    }),
  }),

  operation({
    id: "sharing.links",
    method: "GET",
    path: "/sharing/links",
    summary:
      "Shared links, newest first: their note, role, whether they're on (and who turned them off), guests and reports. Page with `before` (a creation time).",
    scope: "sharing:read",
    query: z.object({
      state: z.enum(["on", "off"]).optional(),
      before: z.iso.datetime().optional(),
      limit,
    }),
    handler: async ({ services, input }) => ({
      links: await services.reports.links({
        state: input.query.state,
        before: input.query.before,
        limit: input.query.limit,
      }),
    }),
  }),

  operation({
    id: "sharing.reports",
    method: "GET",
    path: "/sharing/reports",
    summary:
      "Reported links, newest first, with the reason, what the reporter wrote, whether they sent the link's key, and the owner. Page with `before` (a report id).",
    scope: "sharing:read",
    query: z.object({
      status: z.enum(["open", "dismissed", "revoked"]).optional(),
      before: z.uuid().optional(),
      limit,
    }),
    handler: async ({ services, input }) => ({
      reports: await services.reports.list({
        status: input.query.status,
        before: input.query.before,
        limit: input.query.limit,
      }),
    }),
  }),

  operation({
    id: "sharing.reports.reveal",
    method: "POST",
    path: "/sharing/reports/:id/reveal",
    summary:
      "The reported link with the key its reporter sent, to open the note the way anyone with the link could. Recorded in the audit log.",
    scope: "sharing:moderate",
    destructive: true,
    params: z.object({ id: z.uuid() }),
    handler: async ({ services, input, actor }) =>
      services.reports.reveal(input.params.id, actor),
  }),

  operation({
    id: "sharing.reports.dismiss",
    method: "POST",
    path: "/sharing/reports/:id/dismiss",
    summary: "Closes a report without changing the link.",
    scope: "sharing:moderate",
    params: z.object({ id: z.uuid() }),
    handler: async ({ services, input, actor }) => {
      await services.reports.resolve(input.params.id, "dismissed", actor);
    },
  }),

  operation({
    id: "sharing.reports.revoke",
    method: "POST",
    path: "/sharing/reports/:id/revoke",
    summary:
      "Revokes the reported link and closes the report. Everyone using the link loses access at once; the note's owner and the people they added keep it.",
    scope: "sharing:moderate",
    destructive: true,
    params: z.object({ id: z.uuid() }),
    handler: async ({ services, input, actor }) => {
      await services.reports.resolve(input.params.id, "revoked", actor);
    },
  }),

  operation({
    id: "sharing.links.revoke",
    method: "POST",
    path: "/sharing/links/:id/revoke",
    summary:
      "Revokes a shared link without a report. Everyone using it loses access at once.",
    scope: "sharing:moderate",
    destructive: true,
    params: z.object({ id: z.uuid() }),
    handler: async ({ services, input, actor }) => {
      await services.reports.revokeLink(input.params.id, actor);
    },
  }),
];
