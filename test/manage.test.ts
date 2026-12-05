import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { eq } from "drizzle-orm";
import { hmacHex, sha256Hex } from "../src/crypto/secret-box.ts";
import { entitlement, plan, webhookDelivery } from "../src/db/schema/index.ts";
import type { Scope } from "../src/manage/scopes.ts";
import { entitlementInputSchema } from "../src/plans/plan-admin.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import { readyAccount } from "./support/accounts.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";
import { markTwoFactorSignIn } from "./support/two-factor.ts";

const server = await createTestServer({
  CILICA_WEBHOOKS_ALLOW_PRIVATE: "true",
});
const { services, request } = server;
afterAll(() => services.close());

let serviceAccountId: string;
let key: string;

/** Calls the management API with a key. */
function manage(
  path: string,
  init: RequestInit & { json?: unknown } = {},
  apiKey = key,
) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${apiKey}`);
  return request(`/api/manage/v1${path}`, { ...init, headers });
}

beforeAll(async () => {
  serviceAccountId = (
    await services.apiKeys.createServiceAccount({ name: "Billing" }, SYSTEM)
  ).id;
  key = (
    await services.apiKeys.createKey(
      serviceAccountId,
      {
        scopes: [
          "accounts:read",
          "accounts:write",
          "plans:read",
          "entitlements:read",
          "entitlements:write",
        ],
      },
      SYSTEM,
    )
  ).key;
});

describe("API keys", () => {
  test("a bad or missing key is refused the same way", async () => {
    expect((await manage("/accounts", {}, "cilica_nope.nope")).status).toBe(
      401,
    );
    expect((await request("/api/manage/v1/accounts")).status).toBe(401);
  });

  test("scopes limit what a key can do", async () => {
    expect((await manage("/accounts")).status).toBe(200);
    const denied = await manage("/webhooks");
    expect(denied.status).toBe(403);
    expect((await body(denied)).error.message).toContain("webhooks:manage");
  });

  test("revoked keys stop working", async () => {
    const extra = await services.apiKeys.createKey(
      serviceAccountId,
      { scopes: ["accounts:read"] },
      SYSTEM,
    );
    expect((await manage("/accounts", {}, extra.key)).status).toBe(200);
    await services.apiKeys.revokeKey(extra.id, SYSTEM);
    expect((await manage("/accounts", {}, extra.key)).status).toBe(401);
  });

  test("keys limited to an address range refuse other addresses", async () => {
    const limited = await services.apiKeys.createKey(
      serviceAccountId,
      { scopes: ["accounts:read"], allowedIps: ["203.0.113.0/24"] },
      SYSTEM,
    );
    expect((await manage("/accounts", {}, limited.key)).status).toBe(401);
  });

  test("keys that require signatures refuse unsigned and wrongly signed requests", async () => {
    const signed = await services.apiKeys.createKey(
      serviceAccountId,
      { scopes: ["accounts:read"], requireSignature: true },
      SYSTEM,
    );
    expect((await manage("/accounts", {}, signed.key)).status).toBe(401);

    const timestamp = String(Date.now());
    const sign = (secret: string) =>
      hmacHex(
        secret,
        `${timestamp}\nGET\n/api/manage/v1/accounts\n${sha256Hex(new Uint8Array())}`,
      );
    const good = await manage(
      "/accounts",
      {
        headers: {
          "x-cilica-timestamp": timestamp,
          "x-cilica-signature": sign(signed.signingSecret!),
        },
      },
      signed.key,
    );
    expect(good.status).toBe(200);
    const bad = await manage(
      "/accounts",
      {
        headers: {
          "x-cilica-timestamp": timestamp,
          "x-cilica-signature": sign("wrong"),
        },
      },
      signed.key,
    );
    expect(bad.status).toBe(401);
  });
});

describe("operations", () => {
  test("a billing service creates an account and grants it a plan, which the person sees", async () => {
    const email = uniqueEmail("buyer");
    const created = await manage("/accounts", {
      method: "POST",
      json: { email, name: "Buyer", sendInvite: false },
    });
    expect(created.status).toBe(201);
    const { id } = await body(created);

    await services.db.primary.execute(
      `INSERT INTO plan (id, name, features) VALUES ('test-cloud', 'Cloud', '{"sync": true}') ON CONFLICT DO NOTHING`,
    );
    const validUntil = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const granted = await manage("/entitlements", {
      method: "PUT",
      json: {
        subjectType: "user",
        subjectId: id,
        planId: "test-cloud",
        validUntil,
        externalRef: "sub_123",
      },
    });
    expect(granted.status).toBe(200);

    const account = await body(await manage(`/accounts/${id}`));
    expect(account.entitlements.plan.id).toBe("test-cloud");
    expect(account.email).toBe(email);
  });

  test("an Idempotency-Key replays the first response instead of acting twice", async () => {
    const email = uniqueEmail("idem");
    const send = () =>
      manage("/accounts", {
        method: "POST",
        headers: { "idempotency-key": `create-${email}` },
        json: { email, name: "Once", sendInvite: false },
      });
    const first = await body(await send());
    const second = await send();
    expect(second.status).toBe(201);
    expect((await body(second)).id).toBe(first.id);

    // The same key for a different request is refused
    const mismatch = await manage("/accounts", {
      method: "POST",
      headers: { "idempotency-key": `create-${email}` },
      json: { email: uniqueEmail(), name: "Other", sendInvite: false },
    });
    expect(mismatch.status).toBe(409);
  });

  test("destructive operations need an Idempotency-Key through the API", async () => {
    const deleteKey = await services.apiKeys.createKey(
      serviceAccountId,
      { scopes: ["accounts:write"] },
      SYSTEM,
    );
    const target = await services.accounts.provision(
      { email: uniqueEmail(), name: "Gone", sendInvite: false },
      SYSTEM,
    );
    expect(
      (
        await manage(
          `/accounts/${target.id}`,
          { method: "DELETE" },
          deleteKey.key,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await manage(
          `/accounts/${target.id}`,
          {
            method: "DELETE",
            headers: { "idempotency-key": `delete-${target.id}` },
          },
          deleteKey.key,
        )
      ).status,
    ).toBe(202);
  });

  test("the OpenAPI document lists every operation with its scope", async () => {
    const document = await body(await request("/api/manage/v1/openapi.json"));
    expect(document.openapi).toBe("3.1.0");
    expect(document.paths["/accounts"].post.operationId).toBe(
      "accounts.create",
    );
    expect(document.paths["/accounts/{id}"].delete["x-cilica-scope"]).toBe(
      "accounts:write",
    );
  });
});

describe("admin dashboard door", () => {
  /** Signs in as a provisioned account and returns its session cookie. */
  async function signIn(role: "owner" | "support" | "user") {
    const email = uniqueEmail(role);
    const { id } = await services.accounts.provision(
      {
        email,
        name: role,
        password: (await registerPassword(request)).value,
        role,
      },
      SYSTEM,
    );
    const response = await signInWithPassword(request, email);
    return {
      id,
      email,
      cookie: response.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; "),
    };
  }

  test("non-admins and admins without a strong sign-in are refused", async () => {
    const person = await signIn("user");
    expect(
      (
        await request("/api/admin/accounts", {
          headers: { cookie: person.cookie },
        })
      ).status,
    ).toBe(403);

    const owner = await signIn("owner");
    const weak = await request("/api/admin/accounts", {
      headers: { cookie: owner.cookie },
    });
    expect((await body(weak)).error.code).toBe("strong_sign_in_required");
  });

  test("roles limit what an admin can do", async () => {
    const support = await signIn("support");
    await markTwoFactorSignIn(services, support.id);
    expect(
      (
        await request("/api/admin/accounts", {
          headers: { cookie: support.cookie },
        })
      ).status,
    ).toBe(200);
    const write = await request("/api/admin/plans", {
      method: "POST",
      headers: { cookie: support.cookie },
      json: { id: "nope", name: "Nope" },
    });
    expect(write.status).toBe(403);
  });

  test("destructive actions need a fresh sign-in", async () => {
    const owner = await signIn("owner");
    await markTwoFactorSignIn(services, owner.id);
    const target = await services.accounts.provision(
      { email: uniqueEmail(), name: "Target", sendInvite: false },
      SYSTEM,
    );

    // Age the sign-in past the step-up window
    await services.db.primary.execute(
      `UPDATE session SET signed_in_at = signed_in_at - interval '10 minutes' WHERE user_id = '${owner.id}'`,
    );
    const stale = await request(`/api/admin/accounts/${target.id}`, {
      method: "DELETE",
      headers: { cookie: owner.cookie },
    });
    expect((await body(stale)).error.code).toBe("step_up_required");
  });
});

describe("handing out power", () => {
  /** A key with exactly `scopes`. */
  async function keyWith(...scopes: Scope[]) {
    return (
      await services.apiKeys.createKey(serviceAccountId, { scopes }, SYSTEM)
    ).key;
  }

  test("settings:write alone can't change email settings", async () => {
    const writer = await keyWith("settings:write");
    const refused = await manage(
      "/settings/email.from",
      { method: "PUT", json: { value: "x@example.com" } },
      writer,
    );
    expect(refused.status).toBe(403);
    expect((await body(refused)).error.message).toContain("Only owners");
    const owner = await keyWith("settings:write", "admins:manage");
    expect(
      (
        await manage(
          "/settings/email.from",
          { method: "PUT", json: { value: "x@example.com" } },
          owner,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await manage(
          "/settings/server.name",
          { method: "PUT", json: { value: "Writer's" } },
          writer,
        )
      ).status,
    ).toBe(204);
    await services.settings.set("email.from", "", SYSTEM);
  });

  test("accounts:write alone can't give anyone an admin role", async () => {
    const writer = await keyWith("accounts:write");
    for (const role of ["owner", "admin", "support", "billing"]) {
      const refused = await manage(
        "/accounts",
        {
          method: "POST",
          json: {
            email: uniqueEmail(role),
            name: role,
            role,
            sendInvite: false,
          },
        },
        writer,
      );
      expect(refused.status).toBe(403);
      expect((await body(refused)).error.message).toContain("admins:manage");
    }
    const email = uniqueEmail("plain");
    const plain = await manage(
      "/accounts",
      {
        method: "POST",
        json: { email, name: "Plain", role: "user", sendInvite: false },
      },
      writer,
    );
    expect(plain.status).toBe(201);
    expect(
      (await services.accounts.list({ search: email })).accounts.every(
        (row) => row.role === "user",
      ),
    ).toBe(true);
  });

  test("admins:manage can give an admin role", async () => {
    const manager = await keyWith("accounts:write", "admins:manage");
    const made = await manage(
      "/accounts",
      {
        method: "POST",
        json: {
          email: uniqueEmail("support"),
          name: "Support",
          role: "support",
          sendInvite: false,
        },
      },
      manager,
    );
    expect(made.status).toBe(201);
    expect(await services.accounts.roleOf((await body(made)).id)).toBe(
      "support",
    );
  });

  test("accounts:write alone can't change an admin's account", async () => {
    const writer = await keyWith("accounts:write");
    const owner = await services.accounts.provision(
      {
        email: uniqueEmail("owner"),
        name: "Owner",
        role: "owner",
        sendInvite: false,
      },
      SYSTEM,
    );
    const attempts: Array<[string, RequestInit & { json?: unknown }]> = [
      [`/accounts/${owner.id}`, { method: "PATCH", json: { name: "Mine" } }],
      [
        `/accounts/${owner.id}/suspend`,
        { method: "POST", json: { reason: "x" } },
      ],
      [`/accounts/${owner.id}/restore`, { method: "POST" }],
      [`/accounts/${owner.id}/sign-out`, { method: "POST" }],
      [
        `/accounts/${owner.id}/reset-two-factor`,
        { method: "POST", headers: { "idempotency-key": `2fa-${owner.id}` } },
      ],
      [
        `/accounts/${owner.id}`,
        { method: "DELETE", headers: { "idempotency-key": `rm-${owner.id}` } },
      ],
    ];
    for (const [path, init] of attempts) {
      const refused = await manage(path, init, writer);
      expect(refused.status).toBe(403);
      expect((await body(refused)).error.message).toContain("admins:manage");
    }
    expect((await services.accounts.detail(owner.id)).suspended).toBeFalsy();

    // Everyone else's accounts are still accounts:write's to change
    const person = await services.accounts.provision(
      { email: uniqueEmail(), name: "Person", sendInvite: false },
      SYSTEM,
    );
    expect(
      (
        await manage(
          `/accounts/${person.id}`,
          { method: "PATCH", json: { name: "Renamed" } },
          writer,
        )
      ).status,
    ).toBe(204);
  });

  test("a key never gets scopes its maker doesn't hold", async () => {
    const maker = await keyWith("service-accounts:manage", "accounts:read");
    const create = (scopes: string[]) =>
      manage(
        `/service-accounts/${serviceAccountId}/keys`,
        {
          method: "POST",
          headers: {
            "idempotency-key": `key-${scopes.join("+")}-${Date.now()}`,
          },
          json: { scopes },
        },
        maker,
      );

    const refused = await create(["accounts:read", "admins:manage"]);
    expect(refused.status).toBe(403);
    const message = (await body(refused)).error.message;
    expect(message).toContain("admins:manage");
    expect(message).not.toContain("accounts:read");

    expect((await create(["accounts:read"])).status).toBe(201);
  });
});

/** A webhook secret's key, decoded the way Standard Webhooks libraries do. */
function standardKey(secret: string): Uint8Array {
  return Uint8Array.from(atob(secret.slice("whsec_".length)), (c) =>
    c.charCodeAt(0),
  );
}

describe("webhooks", () => {
  test("deliveries are signed in the Standard Webhooks format", async () => {
    // A local receiver standing in for a billing service
    const received: Array<{ headers: Headers; body: string }> = [];
    const receiver = Bun.serve({
      port: 0,
      fetch: async (req) => (
        received.push({ headers: req.headers, body: await req.text() }),
        new Response("ok")
      ),
    });

    const { id, secret } = await services.webhooks.create(
      {
        url: `http://localhost:${receiver.port}/hook`,
        events: ["account.created"],
      },
      SYSTEM,
    );
    services.webhooks.registerWorker();
    services.queue.start();
    await services.webhooks.emit("account.created", { accountId: "a1" });
    for (let tries = 0; tries < 100 && received.length === 0; tries++)
      await Bun.sleep(50);
    await services.queue.stop();
    receiver.stop(true);

    // Verify the signature as a receiver would: Standard Webhooks libraries decode the secret
    // after `whsec_` as standard base64, which `atob` does strictly
    const delivery = received[0]!;
    const signed = `${delivery.headers.get("webhook-id")}.${delivery.headers.get("webhook-timestamp")}.${delivery.body}`;
    const expected = new Bun.CryptoHasher("sha256", standardKey(secret))
      .update(signed)
      .digest("base64");
    expect(delivery.headers.get("webhook-signature")).toBe(`v1,${expected}`);
    expect(JSON.parse(delivery.body).data.accountId).toBe("a1");
    await services.webhooks.remove(id, SYSTEM);
  }, 15_000);

  test("account.created is sent once for every new account, however it was made", async () => {
    const { id } = await services.webhooks.create(
      {
        url: "https://hooks.example.com/accounts",
        events: ["account.created"],
      },
      SYSTEM,
    );
    /** The account.created payloads queued for this endpoint for `email`. */
    const sentFor = async (email: string) =>
      (
        await services.db.primary
          .select({ payload: webhookDelivery.payload })
          .from(webhookDelivery)
          .where(eq(webhookDelivery.endpointId, id))
      )
        .map((row) => row.payload as { type: string; data: { email: string } })
        .filter((payload) => payload.data.email === email);

    // Someone signing up themselves
    await services.settings.set("signup.policy", "open", SYSTEM);
    const selfEmail = uniqueEmail("self");
    const signedUp = await request("/api/auth/sign-up/email", {
      method: "POST",
      json: {
        email: selfEmail,
        password: (await registerPassword(request)).value,
        name: "Self",
      },
    });
    await services.settings.set("signup.policy", "invite", SYSTEM);
    expect(signedUp.status).toBe(200);

    // An account made through the API
    const apiEmail = uniqueEmail("api");
    const made = await manage("/accounts", {
      method: "POST",
      json: { email: apiEmail, name: "Api", sendInvite: false },
    });
    expect(made.status).toBe(201);

    for (const email of [selfEmail, apiEmail]) {
      const sent = await sentFor(email);
      expect(sent.length).toBe(1);
      expect(sent[0]!.type).toBe("account.created");
    }
    await services.webhooks.remove(id, SYSTEM);
  });

  test("every signing secret decodes as standard base64", async () => {
    const { id, secret } = await services.webhooks.create(
      { url: "https://hooks.example.com/cilica", events: ["account.created"] },
      SYSTEM,
    );
    const secrets = [secret];
    for (let i = 0; i < 40; i++)
      secrets.push((await services.webhooks.rotateSecret(id, SYSTEM)).secret);
    for (const each of secrets) {
      expect(each).toMatch(/^whsec_[A-Za-z0-9+/]{32}$/);
      expect(standardKey(each).length).toBe(24);
    }
    await services.webhooks.remove(id, SYSTEM);
  });
});

describe("first-run setup", () => {
  test("a setup code makes the first owner once, then setup closes", async () => {
    const { Setup } = await import("../src/account/setup.ts");
    const setup = new Setup(services);

    // Other tests may have made owners; start from a server with none
    await services.db.primary.execute(
      `UPDATE "user" SET role = 'user' WHERE role = 'owner'`,
    );
    const code = await setup.issueCode(true);
    expect(code).toBeString();

    const wrong = await request("/api/setup", {
      method: "POST",
      json: {
        code: "wrong-code-here",
        email: uniqueEmail(),
        name: "Owner",
        password: "a long enough password",
      },
    });
    expect(wrong.status).toBe(403);
    // A password in the clear is refused; the setup page sends an OPAQUE registration
    const plain = await request("/api/setup", {
      method: "POST",
      json: {
        code,
        email: uniqueEmail("owner"),
        name: "Owner",
        password: "a long enough password",
      },
    });
    expect(plain.status).toBe(400);
    const email = uniqueEmail("owner");
    const made = await request("/api/setup", {
      method: "POST",
      json: {
        code,
        email,
        name: "Owner",
        password: (await registerPassword(request, "a long enough password"))
          .value,
      },
    });
    expect(made.status).toBe(201);
    expect(
      (await signInWithPassword(request, email, "a long enough password"))
        .status,
    ).toBe(200);
    expect((await body(await request("/api/setup"))).needed).toBeFalse();
    const again = await request("/api/setup", {
      method: "POST",
      json: {
        code,
        email: uniqueEmail(),
        name: "Second",
        password: "a long enough password",
      },
    });
    expect(again.status).toBe(409);
  });
});

describe("deleting accounts", () => {
  test("the server's only owner can't be deleted", async () => {
    // Start from a server with exactly one owner
    await services.db.primary.execute(
      `UPDATE "user" SET role = 'user' WHERE role = 'owner'`,
    );
    const first = await services.accounts.provision(
      { email: uniqueEmail("owner"), name: "First", sendInvite: false },
      SYSTEM,
    );
    await services.accounts.update(first.id, { role: "owner" }, SYSTEM);
    await expect(
      services.purge.schedule(first.id, SYSTEM),
    ).rejects.toMatchObject({
      code: "last_owner",
    });

    // With a second owner the first can go, and then the second is the last
    const second = await services.accounts.provision(
      { email: uniqueEmail("owner"), name: "Second", sendInvite: false },
      SYSTEM,
    );
    await services.accounts.update(second.id, { role: "owner" }, SYSTEM);
    await services.purge.schedule(first.id, SYSTEM);
    await expect(
      services.purge.schedule(second.id, SYSTEM),
    ).rejects.toMatchObject({
      code: "last_owner",
    });
  });

  test("an organisation's only owner can't be deleted", async () => {
    const person = await services.accounts.provision(
      { email: uniqueEmail(), name: "Org owner", sendInvite: false },
      SYSTEM,
    );
    const org = await services.organizations.create(
      {
        name: "Solo",
        slug: `solo-${Bun.randomUUIDv7().slice(-8)}`,
        ownerId: person.id,
      },
      SYSTEM,
    );
    await expect(
      services.purge.schedule(person.id, SYSTEM),
    ).rejects.toMatchObject({
      code: "last_owner",
    });

    // Removing the organisation takes its plans with it, then they can go
    await services.planAdmin.grant(
      entitlementInputSchema.parse({
        subjectType: "organization",
        subjectId: org.id,
        planId: "standard",
      }),
      SYSTEM,
    );
    await services.organizations.remove(org.id, SYSTEM);
    expect(
      await services.planAdmin.entitlementsFor("organization", org.id),
    ).toEqual([]);
    await services.purge.schedule(person.id, SYSTEM);
  });
});

describe("organisation seats", () => {
  /** An organisation with an owner, on a plan with `seats` seats. */
  async function organisation(seats: number) {
    const owner = await readyAccount(server);
    const org = await services.organizations.create(
      {
        name: "Seats",
        slug: `seats-${Bun.randomUUIDv7().slice(-8)}`,
        ownerId: owner.userId,
      },
      SYSTEM,
    );
    const planId = `test-seats-${seats}`;
    await services.db.primary
      .insert(plan)
      .values({ id: planId, name: "Seats", features: {}, quotas: { seats } })
      .onConflictDoNothing();
    await services.db.primary.insert(entitlement).values({
      subjectType: "organization",
      subjectId: org.id,
      planId,
      source: "test",
    });
    return { owner, org };
  }

  /** A fresh account that isn't in any organisation. */
  const person = async () =>
    (
      await services.accounts.provision(
        { email: uniqueEmail(), name: "Someone", sendInvite: false },
        SYSTEM,
      )
    ).id;

  test("the dashboard adds members only while seats are free", async () => {
    const { org } = await organisation(2);
    await services.organizations.addMember(
      org.id,
      { userId: await person(), role: "member" },
      SYSTEM,
    );
    await expect(
      services.organizations.addMember(
        org.id,
        { userId: await person(), role: "member" },
        SYSTEM,
      ),
    ).rejects.toMatchObject({ code: "no_seats" });
  });

  test("Better Auth's own routes can't invite, accept or change members", async () => {
    const { owner, org } = await organisation(1);
    const post = (path: string, json: unknown) =>
      request(`/api/auth/organization/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${owner.token}` },
        json,
      });
    for (const [path, json] of [
      [
        "invite-member",
        { email: uniqueEmail(), role: "member", organizationId: org.id },
      ],
      ["accept-invitation", { invitationId: Bun.randomUUIDv7() }],
      [
        "update-member-role",
        { memberId: Bun.randomUUIDv7(), role: "owner", organizationId: org.id },
      ],
      [
        "remove-member",
        { memberIdOrEmail: owner.email, organizationId: org.id },
      ],
      ["leave", { organizationId: org.id }],
      ["delete", { organizationId: org.id }],
    ] as const)
      expect((await post(path, json)).status).toBe(404);
  });

  test("Better Auth's server-side add stops at the plan's seats", async () => {
    const { org } = await organisation(1);
    await expect(
      services.auth.api.addMember({
        body: {
          userId: await person(),
          role: "member",
          organizationId: org.id,
        },
      }),
    ).rejects.toThrow();
    const [taken] = await services.db
      .sql`SELECT count(*)::int AS n FROM member WHERE organization_id = ${org.id}`;
    expect(taken.n).toBe(1);
  });
});

describe("audit details", () => {
  test("emails stay readable at any depth while secrets are redacted", async () => {
    const targetId = Bun.randomUUIDv7();
    await services.audit.record(SYSTEM, {
      action: "test.audit",
      targetType: "test",
      targetId,
      after: {
        email: "top@example.com",
        invite: { email: "nested@example.com", token: "MARKER-AUDIT" },
      },
    });
    const [entry] = await services.audit.list({ targetId });
    expect(entry!.after).toEqual({
      email: "top@example.com",
      invite: { email: "nested@example.com", token: "[redacted]" },
    });
  });
});

describe("webhook addresses", () => {
  test("allowing private addresses doesn't allow plain http to public ones", async () => {
    // This server allows private addresses, so local http is fine but public http isn't
    await expect(
      services.webhooks.create(
        { url: "http://93.184.215.14/hook", events: ["account.created"] },
        SYSTEM,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      services.webhooks.create(
        { url: "ftp://127.0.0.1/hook", events: ["account.created"] },
        SYSTEM,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
