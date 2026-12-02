import { and, count, desc, eq, lt } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { Database } from "../db/database.ts";
import { entitlement, member, organization, user } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Entitlements } from "../plans/entitlements.ts";

/** Roles inside an organisation (Better Auth's organisation plugin). */
export type OrganizationRole = "owner" | "admin" | "member";

/**
 * Organisations for teams (plan §13, §14): seats, members and the plan that covers them. Built on
 * Better Auth's organisation tables. Adding a member beyond the plan's seats is refused.
 */
export class Organizations {
  constructor(
    private readonly db: Database,
    private readonly entitlements: Entitlements,
    private readonly audit: AuditLog,
  ) {}

  /** Organisations, newest first, cursor-paginated by id. */
  async list(query: { before?: string; limit?: number }) {
    const limit = Math.min(query.limit ?? 50, 200);
    const rows = await this.db.reader
      .select({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        createdAt: organization.createdAt,
      })
      .from(organization)
      .where(query.before ? lt(organization.id, query.before) : undefined)
      .orderBy(desc(organization.id))
      .limit(limit + 1);
    return {
      organizations: rows.slice(0, limit),
      next: rows.length > limit ? rows[limit - 1]!.id : null,
    };
  }

  /** Creates an organisation with its first owner. */
  async create(
    input: { name: string; slug: string; ownerId: string },
    actor: Actor,
  ) {
    const id = Bun.randomUUIDv7();
    await this.db.primary.transaction(async (tx) => {
      const [owner] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, input.ownerId));
      if (!owner)
        throw HttpError.badRequest("There's no account with that owner id.");
      const inserted = await tx
        .insert(organization)
        .values({
          id,
          name: input.name,
          slug: input.slug,
          createdAt: new Date(),
        })
        .onConflictDoNothing()
        .returning({ id: organization.id });
      if (inserted.length === 0)
        throw HttpError.conflict(
          "An organisation with that slug already exists.",
          "slug_taken",
        );
      await tx.insert(member).values({
        id: Bun.randomUUIDv7(),
        organizationId: id,
        userId: input.ownerId,
        role: "owner",
        createdAt: new Date(),
      });
      await this.audit.record(
        actor,
        {
          action: "organization.create",
          targetType: "organization",
          targetId: id,
          after: input,
        },
        tx,
      );
    });
    return { id, ...input };
  }

  /** An organisation with its members. */
  async detail(id: string) {
    const [org] = await this.db.reader
      .select()
      .from(organization)
      .where(eq(organization.id, id));
    if (!org) throw HttpError.notFound("There's no organisation with that id.");
    const members = await this.db.reader
      .select({
        id: member.id,
        userId: member.userId,
        role: member.role,
        email: user.email,
        name: user.name,
        createdAt: member.createdAt,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, id));
    return { ...org, members };
  }

  /** Adds someone, within the seats the organisation's plan allows. */
  async addMember(
    id: string,
    input: { userId: string; role: OrganizationRole },
    actor: Actor,
  ) {
    await this.db.primary.transaction(async (tx) => {
      // Lock the organisation so two adds can't both take the last seat
      const [org] = await tx
        .select({ id: organization.id })
        .from(organization)
        .where(eq(organization.id, id))
        .for("update");
      if (!org)
        throw HttpError.notFound("There's no organisation with that id.");
      const seats = await this.seats(id);
      const [taken] = await tx
        .select({ count: count() })
        .from(member)
        .where(eq(member.organizationId, id));
      if (seats !== undefined && (taken?.count ?? 0) >= seats)
        throw HttpError.conflict(
          "Every seat in this organisation's plan is taken. Add seats first.",
          "no_seats",
        );
      const [existing] = await tx
        .select({ id: member.id })
        .from(member)
        .where(
          and(eq(member.organizationId, id), eq(member.userId, input.userId)),
        );
      if (existing)
        throw HttpError.conflict(
          "That person is already a member.",
          "already_member",
        );
      await tx.insert(member).values({
        id: Bun.randomUUIDv7(),
        organizationId: id,
        userId: input.userId,
        role: input.role,
        createdAt: new Date(),
      });
      await this.audit.record(
        actor,
        {
          action: "organization.add_member",
          targetType: "organization",
          targetId: id,
          after: input,
        },
        tx,
      );
    });
  }

  /** Removes someone. The last owner can't be removed. */
  async removeMember(id: string, userId: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const members = await tx
        .select({ userId: member.userId, role: member.role })
        .from(member)
        .where(eq(member.organizationId, id))
        .for("update");
      const leaving = members.find((row) => row.userId === userId);
      if (!leaving) throw HttpError.notFound("That person isn't a member.");
      if (
        leaving.role === "owner" &&
        members.filter((row) => row.role === "owner").length === 1
      ) {
        throw HttpError.conflict(
          "This is the organisation's only owner. Make someone else an owner first.",
          "last_owner",
        );
      }
      await tx
        .delete(member)
        .where(and(eq(member.organizationId, id), eq(member.userId, userId)));
      await this.audit.record(
        actor,
        {
          action: "organization.remove_member",
          targetType: "organization",
          targetId: id,
          after: { userId },
        },
        tx,
      );
    });
  }

  /**
   * Deletes an organisation and the plans granted to it. Its members keep their accounts and their
   * own plans. Returns the members, whose entitlements changed.
   */
  async remove(id: string, actor: Actor): Promise<string[]> {
    return this.db.primary.transaction(async (tx) => {
      const members = await tx
        .select({ userId: member.userId })
        .from(member)
        .where(eq(member.organizationId, id));
      const [row] = await tx
        .delete(organization)
        .where(eq(organization.id, id))
        .returning({ id: organization.id });
      if (!row)
        throw HttpError.notFound("There's no organisation with that id.");

      // Its entitlements have no foreign key, so clear them with it
      await tx
        .delete(entitlement)
        .where(
          and(
            eq(entitlement.subjectType, "organization"),
            eq(entitlement.subjectId, id),
          ),
        );
      await this.audit.record(
        actor,
        {
          action: "organization.delete",
          targetType: "organization",
          targetId: id,
        },
        tx,
      );
      return members.map((row) => row.userId);
    });
  }

  /** Seats from the best plan granted to the organisation, or undefined for unlimited. */
  private async seats(id: string): Promise<number | undefined> {
    return (await this.entitlements.forOrganization(id)).quotas.seats;
  }
}
