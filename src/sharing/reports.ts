import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { SecretBox } from "../crypto/secret-box.ts";
import type { Database } from "../db/database.ts";
import {
  linkGuest,
  linkReport,
  shareLink,
  space,
  spaceMember,
  spaceSync,
  user,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Limiter } from "../limits/limiter.ts";
import type { Webhooks } from "../webhooks/webhooks.ts";
import type { Sharing } from "./sharing.ts";

/** Reasons someone can give for a report. */
export const REPORT_REASONS = [
  "spam",
  "harassment",
  "illegal",
  "malware",
  "other",
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** Reports one address may send per hour. */
const REPORTS_PER_HOUR = 10;

/** Longest description a reporter can write. */
const MAX_DETAILS = 2000;

/** A link secret as the fragment carries it: 32 bytes of unpadded base64url. */
const FRAGMENT = /^[A-Za-z0-9_-]{43}$/;

/**
 * The abuse report queue, and what moderators see of shared notes (plan §13, §16). Content is
 * encrypted, so this is metadata only: who owns a shared space, how many people are in it, how
 * big it is, its link and the reports about it. A report can carry the link's key when the
 * reporter agrees; it's sealed at rest, and an admin who opens it is audited.
 */
export class Reports {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly audit: AuditLog,
    private readonly limiter: Limiter,
    private readonly webhooks: Webhooks,
    private readonly sharing: Sharing,
    private readonly publicUrl: URL,
  ) {}

  // ---------- Reporting ---------- //

  /** Files a report about a link that's on. Anyone with the link can, with or without an account. */
  async report(
    linkId: string,
    input: { reason: ReportReason; details?: string; secret?: string },
    reporter: { userId?: string; ip: string },
  ): Promise<{ id: string }> {
    const rate = await this.limiter.hit(
      `link:report:${reporter.ip}`,
      REPORTS_PER_HOUR,
      60 * 60 * 1000,
    );
    if (!rate.allowed)
      throw HttpError.tooManyRequests(rate.retryAfterMs / 1000);
    if (input.secret !== undefined && !FRAGMENT.test(input.secret))
      throw HttpError.badRequest(
        "The link's key isn't complete. Copy the whole link and try again.",
      );
    const details = input.details?.trim().slice(0, MAX_DETAILS) || null;
    const [link] = await this.db.primary
      .select({ spaceId: shareLink.spaceId })
      .from(shareLink)
      .where(eq(shareLink.id, linkId));
    if (!link) throw HttpError.notFound("This link doesn't exist any more.");

    const [row] = await this.db.primary
      .insert(linkReport)
      .values({
        linkId,
        spaceId: link.spaceId,
        reason: input.reason,
        details: details
          ? await this.box.seal(details, `report-details:${linkId}`)
          : null,
        sealedSecret: input.secret
          ? await this.box.seal(input.secret, `report-secret:${linkId}`)
          : null,
        reporterId: reporter.userId ?? null,
      })
      .returning({ id: linkReport.id });
    await this.webhooks.emit("link.reported", {
      reportId: row!.id,
      linkId,
      spaceId: link.spaceId,
      reason: input.reason,
      withKey: input.secret !== undefined,
    });
    return { id: row!.id };
  }

  // ---------- Moderation ---------- //

  /** Reports, newest first, with their link's and space's metadata. Filter by status; page with `before`. */
  async list(query: {
    status?: "open" | "dismissed" | "revoked";
    before?: string;
    limit?: number;
  }) {
    const rows = await this.db.primary
      .select({
        id: linkReport.id,
        linkId: linkReport.linkId,
        spaceId: linkReport.spaceId,
        reason: linkReport.reason,
        details: linkReport.details,
        withKey: sql<boolean>`${linkReport.sealedSecret} is not null`,
        reporterId: linkReport.reporterId,
        status: linkReport.status,
        resolvedBy: linkReport.resolvedBy,
        resolvedAt: linkReport.resolvedAt,
        createdAt: linkReport.createdAt,
        linkRole: shareLink.role,
        linkOn: sql<boolean>`${shareLink.disabledAt} is null`,
        ownerId: space.ownerId,
        ownerEmail: user.email,
        ownerBanned: user.banned,
      })
      .from(linkReport)
      .innerJoin(shareLink, eq(shareLink.id, linkReport.linkId))
      .leftJoin(space, eq(space.id, linkReport.spaceId))
      .leftJoin(user, eq(user.id, space.ownerId))
      .where(
        and(
          query.status ? eq(linkReport.status, query.status) : undefined,
          query.before ? lt(linkReport.id, query.before) : undefined,
        ),
      )
      .orderBy(desc(linkReport.id))
      .limit(Math.min(query.limit ?? 50, 200));
    const out = [];
    for (const row of rows)
      out.push({
        ...row,
        details: row.details
          ? await this.box.open(row.details, `report-details:${row.linkId}`)
          : null,
        ownerSuspended: row.ownerBanned === true,
      });
    return out;
  }

  /**
   * The reported link with its key, so an admin can open it the way anyone with it could. Only
   * when the reporter sent the key; every reveal is audited.
   */
  async reveal(reportId: string, actor: Actor): Promise<{ url: string }> {
    const [row] = await this.db.primary
      .select()
      .from(linkReport)
      .where(eq(linkReport.id, reportId));
    if (!row) throw HttpError.notFound();
    if (!row.sealedSecret)
      throw HttpError.conflict(
        "The reporter didn't send the link's key, so the note can't be opened.",
        "no_key",
      );
    const secret = await this.box.open(
      row.sealedSecret,
      `report-secret:${row.linkId}`,
    );
    await this.audit.record(actor, {
      action: "report.reveal",
      targetType: "report",
      targetId: reportId,
      after: { linkId: row.linkId },
    });
    return {
      url: new URL(
        `/shared/${row.linkId}#${secret}`,
        this.publicUrl,
      ).toString(),
    };
  }

  /** Closes a report: dismissed, or the link revoked (which also ends every session through it). */
  async resolve(
    reportId: string,
    outcome: "dismissed" | "revoked",
    actor: Actor,
  ): Promise<void> {
    const [row] = await this.db.primary
      .select()
      .from(linkReport)
      .where(eq(linkReport.id, reportId));
    if (!row) throw HttpError.notFound();
    if (outcome === "revoked") {
      const [link] = await this.db.primary
        .select({ disabledAt: shareLink.disabledAt })
        .from(shareLink)
        .where(eq(shareLink.id, row.linkId));
      if (link && !link.disabledAt)
        await this.sharing.disableLink(
          row.spaceId,
          "moderation",
          actor,
          row.linkId,
        );
    }
    await this.db.primary.transaction(async (tx) => {
      await tx
        .update(linkReport)
        .set({
          status: outcome,
          resolvedBy: actor.id ?? actor.type,
          resolvedAt: new Date(),
        })
        .where(eq(linkReport.id, reportId));
      await this.audit.record(
        actor,
        {
          action: `report.${outcome === "dismissed" ? "dismiss" : "revoke"}`,
          targetType: "report",
          targetId: reportId,
          after: { linkId: row.linkId },
        },
        tx,
      );
    });
  }

  /** Revokes a link directly, without a report. */
  async revokeLink(linkId: string, actor: Actor): Promise<void> {
    const [link] = await this.db.primary
      .select({ spaceId: shareLink.spaceId })
      .from(shareLink)
      .where(eq(shareLink.id, linkId));
    if (!link) throw HttpError.notFound();
    await this.sharing.disableLink(link.spaceId, "moderation", actor, linkId);
  }

  // ---------- Metadata ---------- //

  /** Counts for the dashboard: shared spaces, links on, guests, and open reports. */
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
      openReports: await count(
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(linkReport)
          .where(eq(linkReport.status, "open")),
      ),
    };
  }

  /** Shared spaces, newest first, by metadata: owner, people, size, link and reports. Page with `before` (a creation time). */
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
        openReports: sql<number>`(select count(*)::int from link_report r where r.space_id = ${space.id} and r.status = 'open')`,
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

  /** Links, newest first: their space, role, whether they're on, guests and reports. Page with `before` (a creation time). */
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
        reports: sql<number>`(select count(*)::int from link_report r where r.link_id = ${shareLink.id})`,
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
