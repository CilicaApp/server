import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { Actor } from "../audit/audit-log.ts";
import type { Database } from "../db/database.ts";
import {
  linkGuest,
  shareLink,
  space,
  spaceMember,
  user,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Sharing } from "./sharing.ts";

/**
 * What admins see of shared notes (plan §13): metadata only, since content is encrypted and the
 * server never holds a note's or a link's key. Who owns a shared space, how many people are in it,
 * how big it is and its link; and turning a link off, which ends every session through it.
 */
export class Moderation {
  constructor(
    private readonly db: Database,
    private readonly sharing: Sharing,
  ) {}

  // ---------- Links ---------- //

  /** Turns a link off. Everyone using it loses access at once; members keep theirs. */
  async revokeLink(linkId: string, actor: Actor): Promise<void> {
    const [link] = await this.db.primary
      .select({ spaceId: shareLink.spaceId })
      .from(shareLink)
      .where(eq(shareLink.id, linkId));
    if (!link) throw HttpError.notFound();
    await this.sharing.disableLink(link.spaceId, "moderation", actor, linkId);
  }

  // ---------- Metadata ---------- //

  /** Counts for the dashboard: shared spaces, members, links on and guests. */
  async overview() {
    const count = async (query: Promise<Array<{ count: number }>>) =>
      (await query)[0]?.count ?? 0;
    const db = this.db.primary;
    return {
      sharedSpaces: await count(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(space)
          .where(eq(space.kind, "shared")),
      ),
      members: await count(
        db.select({ count: sql<number>`count(*)::int` }).from(spaceMember),
      ),
      linksOn: await count(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(shareLink)
          .where(sql`${shareLink.disabledAt} is null`),
      ),
      guests: await count(
        db.select({ count: sql<number>`count(*)::int` }).from(linkGuest),
      ),
    };
  }

  /** Shared spaces, newest first, by metadata: owner, people, size and link. Page with `before` (a creation time). */
  async spaces(query: { ownerId?: string; before?: string; limit?: number }) {
    return this.db.primary
      .select({
        id: space.id,
        ownerId: space.ownerId,
        ownerEmail: user.email,
        epoch: space.epoch,
        createdAt: space.createdAt,
        members: sql<number>`(select count(*)::int from space_member m where m.space_id = ${space.id})`,
        bytes: sql<number>`coalesce((select s.bytes from space_sync s where s.space_id = ${space.id}), 0)::bigint`,
        linkId: sql<
          string | null
        >`(select l.id from share_link l where l.space_id = ${space.id} and l.disabled_at is null)`,
        linkRole: sql<
          number | null
        >`(select l.role from share_link l where l.space_id = ${space.id} and l.disabled_at is null)`,
      })
      .from(space)
      .innerJoin(user, eq(user.id, space.ownerId))
      .where(
        and(
          eq(space.kind, "shared"),
          query.ownerId ? eq(space.ownerId, query.ownerId) : undefined,
          query.before
            ? lt(space.createdAt, new Date(query.before))
            : undefined,
        ),
      )
      .orderBy(desc(space.createdAt))
      .limit(Math.min(query.limit ?? 50, 200));
  }

  /** Links, newest first: their space, role, whether they're on, and guests. Page with `before` (a creation time). */
  async links(query: {
    state?: "on" | "off";
    before?: string;
    limit?: number;
  }) {
    return this.db.primary
      .select({
        id: shareLink.id,
        spaceId: shareLink.spaceId,
        role: shareLink.role,
        createdAt: shareLink.createdAt,
        disabledAt: shareLink.disabledAt,
        disabledReason: shareLink.disabledReason,
        ownerId: space.ownerId,
        ownerEmail: user.email,
        guests: sql<number>`(select count(*)::int from link_guest g where g.link_id = ${shareLink.id})`,
      })
      .from(shareLink)
      .innerJoin(space, eq(space.id, shareLink.spaceId))
      .innerJoin(user, eq(user.id, space.ownerId))
      .where(
        and(
          query.state === "on"
            ? sql`${shareLink.disabledAt} is null`
            : query.state === "off"
              ? sql`${shareLink.disabledAt} is not null`
              : undefined,
          query.before
            ? lt(shareLink.createdAt, new Date(query.before))
            : undefined,
        ),
      )
      .orderBy(desc(shareLink.createdAt))
      .limit(Math.min(query.limit ?? 50, 200));
  }
}
