import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { Database } from "../db/database.ts";
import { entitlement, member, plan } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";

/** Plan features as admins and services set them. */
export const featuresSchema = z
  .object({
    sync: z.boolean(),
    backup: z.boolean(),
    webEditor: z.boolean(),
    sharing: z.boolean(),
    linkSharing: z.boolean(),
    collaboration: z.boolean(),
    transcription: z.boolean(),
    ai: z.boolean(),
    remoteTasks: z.boolean(),
  })
  .partial();

/** Plan quotas. Leave one out for unlimited. */
export const quotasSchema = z
  .object({
    storageBytes: z.number().int().nonnegative(),
    transcriptionSecondsPerMonth: z.number().int().nonnegative(),
    aiCreditsPerMonth: z.number().int().nonnegative(),
    seats: z.number().int().positive(),
    remoteTasks: z.number().int().nonnegative(),
  })
  .partial();

/** A plan as created or edited. */
export const planInputSchema = z.object({
  id: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9-]{1,40}$/,
      "use lowercase letters, numbers and hyphens",
    ),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(400).default(""),
  features: featuresSchema.default({}),
  quotas: quotasSchema.default({}),
  addon: z.boolean().default(false),
});

/** An entitlement as granted. */
export const entitlementInputSchema = z.object({
  subjectType: z.enum(["user", "organization"]),
  subjectId: z.string().min(1),
  planId: z.string().min(1),
  validUntil: z.iso.datetime().nullable().default(null),
  graceDays: z.number().int().min(0).max(90).default(14),
  overrides: z
    .object({
      features: featuresSchema.optional(),
      quotas: quotasSchema.optional(),
    })
    .default({}),
  externalRef: z.string().max(200).nullable().default(null),
});

/** Who should hear that entitlements changed. */
export type EntitlementListener = (
  userIds: string[],
  change: {
    subjectType: string;
    subjectId: string;
    planId: string;
    action: "granted" | "revoked";
  },
) => Promise<void>;

/**
 * Editing plans and granting entitlements (plan §10), for the dashboard and the management API.
 * Every change is audited, and the affected people's devices are told at once so the app updates
 * within seconds.
 */
export class PlanAdmin {
  private listener: EntitlementListener = async () => undefined;

  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
  ) {}

  /** Sets who hears about entitlement changes (realtime and webhooks). */
  onChange(listener: EntitlementListener): void {
    this.listener = listener;
  }

  // ---------- Plans ---------- //

  /** Every plan, archived ones last. */
  async list() {
    return this.db.reader
      .select()
      .from(plan)
      .orderBy(sql`${plan.archivedAt} IS NOT NULL`, plan.createdAt);
  }

  /** Creates a plan. */
  async create(input: z.output<typeof planInputSchema>, actor: Actor) {
    return this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .insert(plan)
        .values(input)
        .onConflictDoNothing()
        .returning();
      if (!row)
        throw HttpError.conflict(
          "A plan with that id already exists.",
          "plan_exists",
        );
      await this.audit.record(
        actor,
        {
          action: "plan.create",
          targetType: "plan",
          targetId: input.id,
          after: input,
        },
        tx,
      );
      return row;
    });
  }

  /** Edits a plan's name, description, features or quotas. Existing entitlements follow it. */
  async update(
    id: string,
    input: Partial<Omit<z.output<typeof planInputSchema>, "id" | "addon">>,
    actor: Actor,
  ) {
    const row = await this.db.primary.transaction(async (tx) => {
      // Lock the plan so the recorded "before" is what this change replaced
      const [before] = await tx
        .select()
        .from(plan)
        .where(eq(plan.id, id))
        .for("update");
      if (!before) throw HttpError.notFound("There's no plan with that id.");
      const [updated] = await tx
        .update(plan)
        .set({ ...input, updatedAt: new Date() })
        .where(eq(plan.id, id))
        .returning();
      await this.audit.record(
        actor,
        {
          action: "plan.update",
          targetType: "plan",
          targetId: id,
          before: {
            name: before.name,
            features: before.features,
            quotas: before.quotas,
          },
          after: input,
        },
        tx,
      );
      return updated!;
    });
    await this.notifyPlanHolders(id);
    return row;
  }

  /** Makes a plan the default for accounts without an entitlement. */
  async setDefault(id: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [target] = await tx
        .select()
        .from(plan)
        .where(and(eq(plan.id, id), isNull(plan.archivedAt)));
      if (!target)
        throw HttpError.notFound("There's no active plan with that id.");
      if (target.addon)
        throw HttpError.badRequest("An add-on can't be the default plan.");
      await tx.update(plan).set({ isDefault: false }).where(ne(plan.id, id));
      await tx.update(plan).set({ isDefault: true }).where(eq(plan.id, id));
      await this.audit.record(
        actor,
        { action: "plan.set_default", targetType: "plan", targetId: id },
        tx,
      );
    });
  }

  /** Archives a plan: no new grants, and existing ones stop counting. The default can't be archived. */
  async archive(id: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .update(plan)
        .set({ archivedAt: new Date() })
        .where(
          and(
            eq(plan.id, id),
            eq(plan.isDefault, false),
            isNull(plan.archivedAt),
          ),
        )
        .returning({ id: plan.id });
      if (!row)
        throw HttpError.badRequest(
          "That plan doesn't exist, is already archived, or is the default. Choose another default first.",
        );
      await this.audit.record(
        actor,
        { action: "plan.archive", targetType: "plan", targetId: id },
        tx,
      );
    });
    await this.notifyPlanHolders(id);
  }

  // ---------- Entitlements ---------- //

  /** Entitlements granted to a person or organisation. */
  async entitlementsFor(
    subjectType: "user" | "organization",
    subjectId: string,
  ) {
    return this.db.reader
      .select()
      .from(entitlement)
      .where(
        and(
          eq(entitlement.subjectType, subjectType),
          eq(entitlement.subjectId, subjectId),
        ),
      );
  }

  /**
   * Grants a plan, or updates the existing grant of the same plan (so a billing service can call
   * this every period to extend `validUntil`).
   */
  async grant(input: z.output<typeof entitlementInputSchema>, actor: Actor) {
    const [target] = await this.db.primary
      .select()
      .from(plan)
      .where(and(eq(plan.id, input.planId), isNull(plan.archivedAt)));
    if (!target)
      throw HttpError.badRequest("There's no active plan with that id.");

    const values = {
      ...input,
      validUntil: input.validUntil ? new Date(input.validUntil) : null,
      source: `${actor.type}:${actor.id ?? "system"}`,
      updatedAt: new Date(),
    };
    const row = await this.db.primary.transaction(async (tx) => {
      const [granted] = await tx
        .insert(entitlement)
        .values(values)
        .onConflictDoUpdate({
          target: [
            entitlement.subjectType,
            entitlement.subjectId,
            entitlement.planId,
          ],
          set: values,
        })
        .returning();
      await this.audit.record(
        actor,
        {
          action: "entitlement.grant",
          targetType: input.subjectType,
          targetId: input.subjectId,
          after: {
            planId: input.planId,
            validUntil: input.validUntil,
            externalRef: input.externalRef,
          },
        },
        tx,
      );
      return granted!;
    });
    await this.listener(
      await this.peopleOf(input.subjectType, input.subjectId),
      {
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        planId: input.planId,
        action: "granted",
      },
    );
    return row;
  }

  /** Removes a grant. The subject falls back to its other plans or the default. */
  async revoke(id: string, actor: Actor): Promise<void> {
    const row = await this.db.primary.transaction(async (tx) => {
      const [removed] = await tx
        .delete(entitlement)
        .where(eq(entitlement.id, id))
        .returning();
      if (!removed)
        throw HttpError.notFound("There's no entitlement with that id.");
      await this.audit.record(
        actor,
        {
          action: "entitlement.revoke",
          targetType: removed.subjectType,
          targetId: removed.subjectId,
          after: { planId: removed.planId },
        },
        tx,
      );
      return removed;
    });
    await this.listener(await this.peopleOf(row.subjectType, row.subjectId), {
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      planId: row.planId,
      action: "revoked",
    });
  }

  // ---------- Helpers ---------- //

  /** The people an entitlement subject covers: the person, or the organisation's members. */
  private async peopleOf(
    subjectType: string,
    subjectId: string,
  ): Promise<string[]> {
    if (subjectType === "user") return [subjectId];
    const members = await this.db.reader
      .select({ userId: member.userId })
      .from(member)
      .where(eq(member.organizationId, subjectId));
    return members.map((row) => row.userId);
  }

  /** Tells everyone holding a plan that what it includes changed. */
  private async notifyPlanHolders(planId: string): Promise<void> {
    const grants = await this.db.reader
      .select({
        subjectType: entitlement.subjectType,
        subjectId: entitlement.subjectId,
      })
      .from(entitlement)
      .where(eq(entitlement.planId, planId));
    for (const grant of grants) {
      await this.listener(
        await this.peopleOf(grant.subjectType, grant.subjectId),
        { ...grant, planId, action: "granted" },
      );
    }
  }
}
