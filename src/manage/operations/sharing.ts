import { z } from "zod";
import { operation } from "../operation.ts";

/** A page size for lists. */
const limit = z.coerce.number().int().min(1).max(200).optional();

/**
 * Shared notes (plan §13), by metadata only: the server can't read a shared note, so admins see
 * who owns it, how many people and links are in it, and can turn a link off.
 */
export const sharingOperations = [
  operation({
    id: "sharing.overview",
    method: "GET",
    path: "/sharing",
    summary:
      "How many notes are shared, with how many people, links on and guests editing through links.",
    scope: "sharing:read",
    handler: async ({ services }) => services.moderation.overview(),
  }),

  operation({
    id: "sharing.spaces",
    method: "GET",
    path: "/sharing/spaces",
    summary:
      "Shared notes, newest first: owner, people, stored size, and the link that's on. Never a title or content. Page with `before` (a creation time).",
    scope: "sharing:read",
    query: z.object({
      accountId: z.string().max(100).optional(),
      before: z.iso.datetime().optional(),
      limit,
    }),
    handler: async ({ services, input }) => ({
      spaces: await services.moderation.spaces({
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
      "Shared links, newest first: their note, role, whether they're on (and who turned them off) and guests. Page with `before` (a creation time).",
    scope: "sharing:read",
    query: z.object({
      state: z.enum(["on", "off"]).optional(),
      before: z.iso.datetime().optional(),
      limit,
    }),
    handler: async ({ services, input }) => ({
      links: await services.moderation.links({
        state: input.query.state,
        before: input.query.before,
        limit: input.query.limit,
      }),
    }),
  }),

  operation({
    id: "sharing.links.revoke",
    method: "POST",
    path: "/sharing/links/:id/revoke",
    summary:
      "Revokes a shared link. Everyone using it loses access at once; the note's owner and the people they added keep it.",
    scope: "sharing:moderate",
    destructive: true,
    params: z.object({ id: z.uuid() }),
    handler: async ({ services, input, actor }) => {
      await services.moderation.revokeLink(input.params.id, actor);
    },
  }),
];
