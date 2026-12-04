import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { type Actor, type AuditEntry, SYSTEM } from "../src/audit/audit-log.ts";
import {
  auditEvent,
  entitlement,
  job,
  plan,
  session,
  user,
  webhookEndpoint,
} from "../src/db/schema/index.ts";
import {
  entitlementInputSchema,
  planInputSchema,
} from "../src/plans/plan-admin.ts";
import { createTestServer, uniqueEmail } from "./harness.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";

const server = await createTestServer({
  CILICA_WEBHOOKS_ALLOW_PRIVATE: "true",
});
const { services, request } = server;
const db = services.db.primary;
afterAll(() => services.close());

/**
 * Runs `fn` with the audit log failing for `action`, the way a failed insert would. The change
 * that action records must then not have happened either.
 */
async function withFailingAudit<T>(action: string, fn: () => Promise<T>) {
  const record = services.audit.record;
  services.audit.record = (async (
    actor: Actor,
    entry: AuditEntry,
    tx?: unknown,
  ) => {
    if (entry.action === action) throw new Error("audit write failed");
    return record.call(services.audit, actor, entry, tx as never);
  }) as typeof record;
  try {
    await expect(fn()).rejects.toThrow("audit write failed");
  } finally {
    services.audit.record = record;
  }
}

/** Audit entries recorded for a target. */
async function entriesFor(targetId: string) {
  return db
    .select({ action: auditEvent.action })
    .from(auditEvent)
    .where(eq(auditEvent.targetId, targetId));
}

describe("an audited change and its entry commit together", () => {
  test("provisioning an account", async () => {
    const email = uniqueEmail();
    const password = (await registerPassword(request)).value;
    await withFailingAudit("account.create", () =>
      services.accounts.provision(
        { email, name: "Never made", password },
        SYSTEM,
      ),
    );
    expect(await db.select().from(user).where(eq(user.email, email))).toEqual(
      [],
    );

    // And when it works, both are there
    const made = await services.accounts.provision(
      { email, name: "Made", sendInvite: false },
      SYSTEM,
    );
    expect((await entriesFor(made.id)).map((row) => row.action)).toContain(
      "account.create",
    );
  });

  test("signing someone out everywhere", async () => {
    const email = uniqueEmail();
    const password = "correct horse battery";
    const { id } = await services.accounts.provision(
      {
        email,
        name: "Signed in",
        password: (await registerPassword(request, password)).value,
      },
      SYSTEM,
    );
    await signInWithPassword(request, email, password);
    const sessionsOf = () =>
      db.select().from(session).where(eq(session.userId, id));
    expect((await sessionsOf()).length).toBe(1);

    await withFailingAudit("account.sign_out_everywhere", () =>
      services.accounts.signOutEverywhere(id, SYSTEM),
    );
    expect((await sessionsOf()).length).toBe(1);
    await services.accounts.signOutEverywhere(id, SYSTEM);
    expect((await sessionsOf()).length).toBe(0);
  });

  test("resending a verification email", async () => {
    const { id } = await services.accounts.provision(
      { email: uniqueEmail(), name: "Unverified", sendInvite: false },
      SYSTEM,
    );
    await withFailingAudit("account.resend_verification", () =>
      services.accounts.resendVerification(id, SYSTEM),
    );
    await services.accounts.resendVerification(id, SYSTEM);
    expect((await entriesFor(id)).map((row) => row.action)).toContain(
      "account.resend_verification",
    );
  });

  test("plan changes", async () => {
    const id = `atomic-${Bun.randomUUIDv7().slice(-8)}`;
    const input = planInputSchema.parse({ id, name: "Atomic" });
    await withFailingAudit("plan.create", () =>
      services.planAdmin.create(input, SYSTEM),
    );
    expect(await db.select().from(plan).where(eq(plan.id, id))).toEqual([]);
    await services.planAdmin.create(input, SYSTEM);

    await withFailingAudit("plan.update", () =>
      services.planAdmin.update(id, { name: "Renamed" }, SYSTEM),
    );
    expect((await db.select().from(plan).where(eq(plan.id, id)))[0]!.name).toBe(
      "Atomic",
    );

    // Granting and revoking
    const person = await services.accounts.provision(
      { email: uniqueEmail(), name: "Holder", sendInvite: false },
      SYSTEM,
    );
    const grant = entitlementInputSchema.parse({
      subjectType: "user",
      subjectId: person.id,
      planId: id,
    });
    await withFailingAudit("entitlement.grant", () =>
      services.planAdmin.grant(grant, SYSTEM),
    );
    const held = () =>
      db.select().from(entitlement).where(eq(entitlement.subjectId, person.id));
    expect(await held()).toEqual([]);
    const granted = await services.planAdmin.grant(grant, SYSTEM);
    await withFailingAudit("entitlement.revoke", () =>
      services.planAdmin.revoke(granted.id, SYSTEM),
    );
    expect((await held()).length).toBe(1);
    await services.planAdmin.revoke(granted.id, SYSTEM);

    await withFailingAudit("plan.archive", () =>
      services.planAdmin.archive(id, SYSTEM),
    );
    expect(
      (await db.select().from(plan).where(eq(plan.id, id)))[0]!.archivedAt,
    ).toBeNull();
  });

  test("webhook changes", async () => {
    const url = "http://127.0.0.1:9/hook";
    const before = (await db.select().from(webhookEndpoint)).length;
    await withFailingAudit("webhook.create", () =>
      services.webhooks.create({ url, events: ["account.created"] }, SYSTEM),
    );
    expect((await db.select().from(webhookEndpoint)).length).toBe(before);

    const { id } = await services.webhooks.create(
      { url, events: ["account.created"] },
      SYSTEM,
    );
    const stored = async () =>
      (
        await db
          .select()
          .from(webhookEndpoint)
          .where(eq(webhookEndpoint.id, id))
      )[0];
    const original = (await stored())!;
    await withFailingAudit("webhook.update", () =>
      services.webhooks.update(id, { description: "Changed" }, SYSTEM),
    );
    await withFailingAudit("webhook.rotate_secret", () =>
      services.webhooks.rotateSecret(id, SYSTEM),
    );
    expect(await stored()).toEqual(original);

    // A replay that isn't recorded doesn't queue a delivery either
    await services.webhooks.emit("account.created", { accountId: "a1" });
    const [delivery] = await services.webhooks.deliveries(id);
    const queued = async () =>
      (
        await db.select().from(job).where(eq(job.queue, "webhooks.deliver"))
      ).filter(
        (row) =>
          (row.payload as { deliveryId?: string }).deliveryId === delivery!.id,
      ).length;
    const jobsBefore = await queued();
    await withFailingAudit("webhook.replay", () =>
      services.webhooks.replay(delivery!.id, SYSTEM),
    );
    expect(await queued()).toBe(jobsBefore);
    await services.webhooks.replay(delivery!.id, SYSTEM);
    expect(await queued()).toBe(jobsBefore + 1);

    // The worker reads payloads with raw SQL, so the replayed job's must be a JSON object there too
    const raw = await services.db.sql<{ payload: unknown }[]>`
      SELECT payload FROM job
      WHERE queue = 'webhooks.deliver' AND payload->>'deliveryId' = ${delivery!.id}`;
    expect(raw.length).toBe(jobsBefore + 1);
    for (const row of raw) {
      expect(row.payload).toEqual({ deliveryId: delivery!.id });
    }

    await withFailingAudit("webhook.delete", () =>
      services.webhooks.remove(id, SYSTEM),
    );
    expect(await stored()).toBeDefined();
    await services.webhooks.remove(id, SYSTEM);
  });
});
