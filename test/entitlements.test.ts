import { afterAll, describe, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import {
  entitlement,
  member,
  organization,
  plan,
} from "../src/db/schema/index.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";

const { services, request } = await createTestServer();
afterAll(() => services.close());
const db = services.db.primary;
const DAY = 24 * 60 * 60 * 1000;

// Plans used by these tests
await db
  .insert(plan)
  .values([
    {
      id: "test-paid",
      name: "Paid",
      features: { sync: true, ai: false },
      quotas: { storageBytes: 1000 },
    },
    {
      id: "test-ai",
      name: "AI",
      addon: true,
      features: { ai: true },
      quotas: { aiCreditsPerMonth: 50 },
    },
  ])
  .onConflictDoNothing();

/** A fresh account to attach entitlements to. */
async function person() {
  return services.accounts.provision(
    { email: uniqueEmail(), name: "P", password: "correct horse battery" },
    SYSTEM,
  );
}

describe("Entitlements", () => {
  test("accounts without an entitlement get the default plan", async () => {
    const user = await person();
    const result = await services.entitlements.forUser(user.id);
    expect(result.plan.id).toBe("standard");
    expect(result.state).toBe("active");
  });

  test("a base plan with an add-on stacked on top", async () => {
    const user = await person();
    await db.insert(entitlement).values([
      {
        subjectType: "user",
        subjectId: user.id,
        planId: "test-paid",
        source: "test",
        validUntil: new Date(Date.now() + DAY),
      },
      {
        subjectType: "user",
        subjectId: user.id,
        planId: "test-ai",
        source: "test",
      },
    ]);
    const result = await services.entitlements.forUser(user.id);
    expect(result.plan.id).toBe("test-paid");
    expect(result.addons.map((addon) => addon.id)).toEqual(["test-ai"]);
    expect(result.features).toMatchObject({ sync: true, ai: true });
    expect(result.quotas.storageBytes).toBe(1000);
  });

  test("past its end date a plan is in grace, then lapses back to the default", async () => {
    const graceUser = await person();
    await db
      .insert(entitlement)
      .values({
        subjectType: "user",
        subjectId: graceUser.id,
        planId: "test-paid",
        source: "test",
        validUntil: new Date(Date.now() - DAY),
      });
    const inGrace = await services.entitlements.forUser(graceUser.id);
    expect(inGrace.state).toBe("grace");
    expect(inGrace.plan.id).toBe("test-paid");

    const lapsedUser = await person();
    await db
      .insert(entitlement)
      .values({
        subjectType: "user",
        subjectId: lapsedUser.id,
        planId: "test-paid",
        source: "test",
        validUntil: new Date(Date.now() - 30 * DAY),
      });
    const lapsed = await services.entitlements.forUser(lapsedUser.id);
    expect(lapsed.state).toBe("lapsed");
    expect(lapsed.plan.id).toBe("standard");
  });

  test("organisation plans cover their members", async () => {
    const user = await person();
    const orgId = Bun.randomUUIDv7();
    await db
      .insert(organization)
      .values({
        id: orgId,
        name: "Team",
        slug: `team-${orgId}`,
        createdAt: new Date(),
      });
    await db
      .insert(member)
      .values({
        id: Bun.randomUUIDv7(),
        organizationId: orgId,
        userId: user.id,
        role: "member",
        createdAt: new Date(),
      });
    await db
      .insert(entitlement)
      .values({
        subjectType: "organization",
        subjectId: orgId,
        planId: "test-paid",
        source: "test",
      });
    expect((await services.entitlements.forUser(user.id)).plan.id).toBe(
      "test-paid",
    );
  });

  test("/api/v1/me needs a session and returns the account and entitlements", async () => {
    expect((await request("/api/v1/me")).status).toBe(401);

    const email = uniqueEmail();
    await services.accounts.provision(
      { email, name: "Me", password: "correct horse battery" },
      SYSTEM,
    );
    const signIn = await request("/api/auth/sign-in/email", {
      method: "POST",
      json: { email, password: "correct horse battery" },
    });
    const token = signIn.headers.get("set-auth-token");
    const me = await body(
      await request("/api/v1/me", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(me.account.email).toBe(email);
    expect(me.entitlements.plan.id).toBe("standard");
  });
});
