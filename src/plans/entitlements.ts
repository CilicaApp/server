import { and, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import {
  entitlement,
  member,
  plan,
  type PlanFeatures,
  type PlanQuotas,
} from "../db/schema/index.ts";

/** Where an account stands with its plan. */
export type EntitlementState = "active" | "grace" | "lapsed";

/** What an account can use right now, as the app and the dashboard see it. */
export interface EffectiveEntitlements {
  plan: { id: string; name: string };
  addons: Array<{ id: string; name: string }>;
  features: PlanFeatures;
  quotas: PlanQuotas;
  state: EntitlementState;
  /** When the current base plan ends, if it does. */
  validUntil: string | null;
}

/** One entitlement joined with its plan. */
type Granted = {
  entitlement: typeof entitlement.$inferSelect;
  plan: typeof plan.$inferSelect;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Works out what an account can use (plan §10): its own entitlements and those of organisations
 * it belongs to, add-ons stacked on the best base plan, overrides applied. A base plan past its
 * grace period no longer counts, and the account falls back to the server's default plan; its
 * data is never deleted by this.
 */
export class Entitlements {
  constructor(private readonly db: Database) {}

  /** The effective entitlements for a user. */
  async forUser(userId: string): Promise<EffectiveEntitlements> {
    // Organisations the person belongs to also grant plans
    const memberships = await this.db.reader
      .select({ id: member.organizationId })
      .from(member)
      .where(eq(member.userId, userId));
    const subjects = or(
      and(
        eq(entitlement.subjectType, "user"),
        eq(entitlement.subjectId, userId),
      ),
      memberships.length > 0
        ? and(
            eq(entitlement.subjectType, "organization"),
            inArray(
              entitlement.subjectId,
              memberships.map((row) => row.id),
            ),
          )
        : undefined,
    );

    return this.resolve(subjects);
  }

  /** The effective entitlements for an organisation, from its own grants only. */
  async forOrganization(
    organizationId: string,
  ): Promise<EffectiveEntitlements> {
    return this.resolve(
      and(
        eq(entitlement.subjectType, "organization"),
        eq(entitlement.subjectId, organizationId),
      ),
    );
  }

  /** Merges the grants matching `subjects` into what they can use. */
  private async resolve(
    subjects: SQL | undefined,
  ): Promise<EffectiveEntitlements> {
    // Every entitlement with its (non-archived) plan
    const granted: Granted[] = await this.db.reader
      .select({ entitlement, plan })
      .from(entitlement)
      .innerJoin(plan, eq(plan.id, entitlement.planId))
      .where(and(subjects, isNull(plan.archivedAt)));

    // Keep only entitlements still active or in grace
    const now = Date.now();
    const live = granted
      .map((row) => ({ ...row, state: stateOf(row.entitlement, now) }))
      .filter((row) => row.state !== "lapsed");

    // Pick the base plan: the live one ending last, or the default plan
    const bases = live
      .filter((row) => !row.plan.addon)
      .sort((a, b) => endOf(b.entitlement) - endOf(a.entitlement));
    const base = bases[0];
    const basePlan = base?.plan ?? (await this.defaultPlan());
    const addons = live.filter((row) => row.plan.addon);

    // Merge: base, then add-ons, then each entitlement's overrides
    const features: PlanFeatures = { ...basePlan.features };
    const quotas: PlanQuotas = { ...basePlan.quotas };
    if (base) applyOverrides(features, quotas, base.entitlement.overrides);
    for (const addon of addons) {
      Object.assign(features, pickTrue(addon.plan.features));
      addQuotas(quotas, addon.plan.quotas);
      applyOverrides(features, quotas, addon.entitlement.overrides);
    }

    // A lapsed account is reported as such, so the app can explain what changed
    const hadBase = granted.some((row) => !row.plan.addon);
    return {
      plan: { id: basePlan.id, name: basePlan.name },
      addons: addons.map((row) => ({ id: row.plan.id, name: row.plan.name })),
      features,
      quotas,
      state: base?.state ?? (hadBase ? "lapsed" : "active"),
      validUntil: base?.entitlement.validUntil?.toISOString() ?? null,
    };
  }

  /** The server's default plan. A migration guarantees one exists. */
  async defaultPlan(): Promise<typeof plan.$inferSelect> {
    const [row] = await this.db.reader
      .select()
      .from(plan)
      .where(and(eq(plan.isDefault, true), isNull(plan.archivedAt)))
      .limit(1);
    if (!row)
      throw new Error(
        "The server has no default plan. Set one in the dashboard under Plans.",
      );
    return row;
  }
}

// ---------- Helpers ---------- //

/** Active until `validUntil`, then in grace for `graceDays`, then lapsed. No date means no end. */
function stateOf(
  row: typeof entitlement.$inferSelect,
  now: number,
): EntitlementState {
  if (!row.validUntil) return "active";
  const end = row.validUntil.getTime();
  if (now <= end) return "active";
  return now <= end + row.graceDays * DAY_MS ? "grace" : "lapsed";
}

/** Sort key: when an entitlement ends, with no end sorting last. */
function endOf(row: typeof entitlement.$inferSelect): number {
  return row.validUntil?.getTime() ?? Number.POSITIVE_INFINITY;
}

/** Only the features an add-on turns on; an add-on never turns a base feature off. */
function pickTrue(features: PlanFeatures): PlanFeatures {
  return Object.fromEntries(Object.entries(features).filter(([, on]) => on));
}

/** Adds an add-on's quotas to the base. Unlimited (missing) stays unlimited. */
function addQuotas(into: PlanQuotas, extra: PlanQuotas): void {
  for (const [key, value] of Object.entries(extra) as Array<
    [keyof PlanQuotas, number]
  >) {
    if (key in into && into[key] !== undefined) into[key] = into[key]! + value;
  }
}

/** Applies an entitlement's overrides on top of what's been merged so far. */
function applyOverrides(
  features: PlanFeatures,
  quotas: PlanQuotas,
  overrides: { features?: PlanFeatures; quotas?: PlanQuotas },
): void {
  Object.assign(features, overrides.features ?? {});
  Object.assign(quotas, overrides.quotas ?? {});
}
