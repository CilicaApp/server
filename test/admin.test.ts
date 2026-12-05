import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FactorNotice } from "../src/account/factor-notice.ts";
import { Access, PAGES, roleFor } from "../src/admin/access.ts";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { passkey } from "../src/db/schema/index.ts";
import type { Email } from "../src/email/mailer.ts";
import { uuidv7Floor } from "../src/manage/insights.ts";
import { PAGE_CSP } from "../src/web/bundle.ts";
import { body, createTestServer, TEST_ORIGIN, uniqueEmail } from "./harness.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";
import {
  enableTwoFactor,
  markTwoFactorSignIn,
  totp,
} from "./support/two-factor.ts";

const server = await createTestServer();
const { services, app, request } = server;
afterAll(async () => {
  app.pages.stop();
  app.adminPages?.stop();
  await services.close();
});

/** Provisions an account with a role, signs it in and returns its session cookie. */
async function signIn(
  role: "owner" | "admin" | "support" | "billing" | "user",
  options: { strong?: boolean } = {},
) {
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
  if (options.strong !== false) await markTwoFactorSignIn(services, id);
  return { id, email, cookie: cookieOf(response) };
}

/** The session cookies a response set, as a `cookie` header. */
function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

describe("the dashboard link on the account pages", () => {
  test("admins get the dashboard's address", async () => {
    for (const role of ["owner", "support"] as const) {
      const { cookie } = await signIn(role, { strong: false });
      const response = await request("/api/v1/home", { headers: { cookie } });
      expect(response.status).toBe(200);
      const { dashboardUrl } = (await response.json()) as {
        dashboardUrl: string | null;
      };
      expect(new URL(dashboardUrl!).pathname).toBe("/admin");
    }
  });

  test("everyone else gets none, and signed out gets nothing at all", async () => {
    const { cookie } = await signIn("user");
    const response = await request("/api/v1/home", { headers: { cookie } });
    expect(await response.json()).toEqual({ dashboardUrl: null });
    expect((await request("/api/v1/home")).status).toBe(401);
  });
});

describe("dashboard pages", () => {
  test("every dashboard path gets the document with a strict CSP, no caching and no framing", async () => {
    for (const path of [
      "/admin",
      "/admin/people",
      "/admin/people/some-id",
      "/admin/setup",
    ]) {
      const response = await request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toStartWith("text/html");
      expect(response.headers.get("content-security-policy")).toBe(PAGE_CSP);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  test("the document has no inline code, and its assets load from under /admin", async () => {
    const html = await (await request("/admin")).text();
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/<style[\s>]/);
    expect(html).not.toMatch(/\sstyle=/);

    const assets = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(
      (m) => m[1]!,
    );
    expect(assets.length).toBeGreaterThan(1);
    for (const asset of assets) {
      expect(asset).toStartWith("/admin/");
      const response = await request(asset);
      expect(response.status).toBe(200);
    }
  });

  test("no asset points at another origin", async () => {
    const html = await (await request("/admin")).text();
    expect(html).not.toMatch(/(?:src|href)="(?:https?:)?\/\//);
  });
});

describe("where the dashboard is served", () => {
  test("CILICA_ADMIN_ENABLED=false turns off the dashboard and its API", async () => {
    const off = await createTestServer({ CILICA_ADMIN_ENABLED: "false" });
    try {
      expect((await off.request("/admin")).status).toBe(404);
      expect((await off.request("/api/admin/me")).status).toBe(404);
      // The management API stays
      expect((await off.request("/api/manage/v1/openapi.json")).status).toBe(
        200,
      );
    } finally {
      off.app.pages.stop();
      await off.services.close();
    }
  });

  test("CILICA_ADMIN_PORT moves the dashboard off the public port", async () => {
    const separate = await createTestServer({ CILICA_ADMIN_PORT: "9091" });
    const on = (port: number, path: string) =>
      separate.app.hono.fetch(new Request(`${TEST_ORIGIN}${path}`), {
        port,
        requestIP: () => null,
      } as never);
    try {
      // The public port no longer answers for the dashboard
      expect((await on(8080, "/admin")).status).toBe(404);
      expect((await on(8080, "/api/admin/me")).status).toBe(404);
      expect((await on(8080, "/healthz")).status).toBe(200);

      // The admin port serves the dashboard and signing in, and nothing else
      expect((await on(9091, "/admin")).status).toBe(200);
      expect((await on(9091, "/api/admin/me")).status).toBe(401);
      expect((await on(9091, "/api/setup")).status).toBe(200);
      expect((await on(9091, "/api/v1/me")).status).toBe(404);
      expect((await on(9091, "/signed-in")).status).toBe(404);
    } finally {
      separate.app.pages.stop();
      separate.app.adminPages?.stop();
      await separate.services.close();
    }
  });

  test("the admin port's origin is trusted for sign-in, and must differ from the main port", async () => {
    const separate = await createTestServer({ CILICA_ADMIN_PORT: "9092" });
    try {
      expect(separate.services.config.adminOrigin?.origin).toBe(
        "http://localhost:9092",
      );
    } finally {
      separate.app.pages.stop();
      separate.app.adminPages?.stop();
      await separate.services.close();
    }
    await expect(
      createTestServer({ CILICA_ADMIN_PORT: "8080", CILICA_PORT: "8080" }),
    ).rejects.toThrow("CILICA_ADMIN_PORT");
  });
});

describe("the signed-in admin", () => {
  test("me answers before strong sign-in is set up, and says what's missing", async () => {
    const owner = await signIn("owner", { strong: false });
    const me = await request("/api/admin/me", {
      headers: { cookie: owner.cookie },
    });
    expect(me.status).toBe(200);
    const data = await body(me);
    expect(data.role).toBe("owner");
    expect(data.serverVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(data.publicUrl).toBe(new URL(data.publicUrl).origin);
    expect(data.signIn).toEqual({
      passkeys: 0,
      twoFactor: false,
      password: true,
    });
    expect(data.scopes).toContain("admins:manage");
    expect(
      new Date(data.expiresAt).getTime() - new Date(data.signedInAt).getTime(),
    ).toBe(12 * 60 * 60 * 1000);
    // Everything else still needs strong sign-in
    const overview = await request("/api/admin/overview", {
      headers: { cookie: owner.cookie },
    });
    expect((await body(overview)).error.code).toBe("strong_sign_in_required");
  });

  test("an expired dashboard sign-in says so", async () => {
    const owner = await signIn("owner");
    await services.db.primary.execute(
      `UPDATE session SET signed_in_at = signed_in_at - interval '13 hours' WHERE user_id = '${owner.id}'`,
    );
    const me = await request("/api/admin/me", {
      headers: { cookie: owner.cookie },
    });
    expect(me.status).toBe(401);
    expect((await body(me)).error.code).toBe("admin_session_expired");
  });

  test("a password-only sign-in must confirm it's them, even when the account has two-factor", async () => {
    // A reset password signs in with only that, whatever the account has set up
    const owner = await signIn("owner", { strong: false });
    await services.db.primary.execute(
      `UPDATE "user" SET two_factor_enabled = true WHERE id = '${owner.id}'`,
    );
    const me = await body(
      await request("/api/admin/me", { headers: { cookie: owner.cookie } }),
    );
    expect(me.signInMethod).toBe("password");
    for (const path of ["/api/admin/overview", "/api/admin/admins"]) {
      const refused = await request(path, {
        headers: { cookie: owner.cookie },
      });
      expect(refused.status).toBe(403);
      expect((await body(refused)).error.code).toBe("step_up_required");
    }
  });

  test("a real two-factor sign-in is recorded on its session and opens the dashboard", async () => {
    const owner = await signIn("owner", { strong: false });
    const secret = await enableTwoFactor(request, owner.email, {
      cookie: owner.cookie,
    });

    // Password first, then the code
    const first = await signInWithPassword(request, owner.email);
    expect((await body(first)).twoFactorRedirect).toBe(true);
    const verified = await request("/api/auth/two-factor/verify-totp", {
      method: "POST",
      headers: { cookie: cookieOf(first) },
      json: { code: totp(secret, Date.now() + 30_000) },
    });
    expect(verified.status).toBe(200);
    const cookie = cookieOf(verified);

    const me = await body(
      await request("/api/admin/me", { headers: { cookie } }),
    );
    expect(me.signInMethod).toBe("two-factor");
    expect(
      (await request("/api/admin/overview", { headers: { cookie } })).status,
    ).toBe(200);
  });

  test("turning on two-factor doesn't make the session that did it any stronger", async () => {
    const owner = await signIn("owner", { strong: false });
    await enableTwoFactor(request, owner.email, { cookie: owner.cookie });
    const rows = await services.db.primary.execute(
      `SELECT sign_in_method FROM session WHERE user_id = '${owner.id}'`,
    );
    expect(rows.map((row) => row.sign_in_method)).toEqual(["password"]);
  });

  test("an admin with a passkey or two-factor adds another only from a session that used one", async () => {
    const owner = await signIn("owner", { strong: false });
    await services.db.primary.execute(
      `UPDATE "user" SET two_factor_enabled = true WHERE id = '${owner.id}'`,
    );
    for (const [path, json] of [
      ["/api/auth/two-factor/enable", { password: "x" }],
      ["/api/auth/passkey/generate-register-options", undefined],
    ] as const) {
      const refused = await request(path, {
        method: json ? "POST" : "GET",
        headers: { cookie: owner.cookie },
        json,
      });
      expect(refused.status).toBe(403);
      expect((await body(refused)).code).toBe("STRONG_SIGN_IN_REQUIRED");
    }

    // Once it signed in with one, it may
    await markTwoFactorSignIn(services, owner.id);
    expect(
      (
        await request("/api/auth/passkey/generate-register-options", {
          headers: { cookie: owner.cookie },
        })
      ).status,
    ).toBe(200);
  });

  test("nobody sets their own session's sign-in method", async () => {
    const owner = await signIn("owner", { strong: false });
    await request("/api/auth/update-session", {
      method: "POST",
      headers: { cookie: owner.cookie },
      json: { signInMethod: "passkey", signedInAt: new Date().toISOString() },
    });
    const rows = await services.db.primary.execute(
      `SELECT sign_in_method FROM session WHERE user_id = '${owner.id}'`,
    );
    expect(rows.map((row) => row.sign_in_method)).toEqual(["password"]);
  });

  test("only owners change email settings, since password resets go by email", async () => {
    const admin = await signIn("admin");
    const owner = await signIn("owner");
    const put = (cookie: string, key: string, value: unknown) =>
      request(`/api/admin/settings/${key}`, {
        method: "PUT",
        headers: { cookie },
        json: { value },
      });

    const refused = await put(admin.cookie, "email.from", "x@example.com");
    expect(refused.status).toBe(403);
    expect((await body(refused)).error.message).toContain("Only owners");
    expect((await put(admin.cookie, "server.name", "Admin's")).status).toBe(
      204,
    );
    expect(
      (await put(owner.cookie, "email.from", "x@example.com")).status,
    ).toBe(204);
    expect(await services.settings.get("email.from")).toBe("x@example.com");
    await services.settings.set("email.from", "", SYSTEM);
  });

  test("writes from another origin are refused", async () => {
    const owner = await signIn("owner");
    const response = await app.hono.fetch(
      new Request(`${TEST_ORIGIN}/api/admin/plans`, {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "nope", name: "Nope" }),
      }),
    );
    expect(response.status).toBe(403);
  });
});

describe("notice of an admin's first passkey or two-factor", () => {
  /** Collects what the outbox is asked to send while `fn` runs. */
  async function emailsDuring(fn: () => Promise<unknown>): Promise<Email[]> {
    const sent: Email[] = [];
    const send = services.outbox.send;
    services.outbox.send = async (email: Email) => {
      sent.push(email);
    };
    try {
      await fn();
    } finally {
      services.outbox.send = send;
    }
    return sent;
  }

  test("turning on two-factor emails an admin what happened and what to do, and audits it", async () => {
    const owner = await signIn("owner", { strong: false });
    let secret = "";
    const sent = await emailsDuring(async () => {
      secret = await enableTwoFactor(request, owner.email, {
        cookie: owner.cookie,
      });
    });
    expect(sent).toHaveLength(1);
    const [email] = sent;
    expect(email!.to).toBe(owner.email);
    expect(email!.subject).toContain("Two-factor sign-in was turned on");
    expect(email!.text).toContain(
      "If it wasn't, someone else has your password",
    );
    expect(email!.text).toContain(`${TEST_ORIGIN}/forgot-password`);
    // Nothing that would help someone sign in
    expect(email!.text).not.toContain(secret);
    expect(email!.html).not.toContain(secret);

    const [event] = await services.audit.list({ targetId: owner.id, limit: 1 });
    expect(event).toMatchObject({
      action: "admin.sign_in_factor_added",
      after: { factor: "two-factor" },
    });
  });

  test("people who aren't admins get no email", async () => {
    const person = await signIn("user", { strong: false });
    const sent = await emailsDuring(() =>
      enableTwoFactor(request, person.email, { cookie: person.cookie }),
    );
    expect(sent).toEqual([]);
  });

  test("only an admin's first passkey is emailed about, even when two arrive at once", async () => {
    const admin = await signIn("admin", { strong: false });
    const notice = new FactorNotice(
      services.db,
      services.audit,
      services.outbox,
      services.templates,
      new URL(TEST_ORIGIN),
    );
    const addPasskey = () =>
      services.db.primary.insert(passkey).values({
        id: Bun.randomUUIDv7(),
        userId: admin.id,
        publicKey: "key",
        credentialID: Bun.randomUUIDv7(),
        counter: 0,
        deviceType: "multiDevice",
        backedUp: true,
      });
    const subjects = async (fn: () => Promise<unknown>) =>
      (await emailsDuring(fn)).map((email) => email.subject);

    // Two registered at the same moment: one email between them
    await addPasskey();
    await addPasskey();
    expect(
      await subjects(() =>
        Promise.all([
          notice.added(admin.id, "passkey"),
          notice.added(admin.id, "passkey"),
        ]),
      ),
    ).toEqual([expect.stringContaining("A passkey was added")]);

    // Another one later isn't a first
    await addPasskey();
    expect(await subjects(() => notice.added(admin.id, "passkey"))).toEqual([]);

    // Once they're all gone, the next one is a first again
    await services.db.primary
      .delete(passkey)
      .where(eq(passkey.userId, admin.id));
    await addPasskey();
    expect(await subjects(() => notice.added(admin.id, "passkey"))).toEqual([
      expect.stringContaining("A passkey was added"),
    ]);
  });
});

describe("dashboard operations", () => {
  test("the overview reports health, counts, sign-ups and what's left to set up", async () => {
    const owner = await signIn("owner");
    const response = await request("/api/admin/overview", {
      headers: { cookie: owner.cookie },
    });
    expect(response.status).toBe(200);
    const data = await body(response);
    expect(
      data.health.map((cell: { service: string }) => cell.service),
    ).toEqual([
      "api",
      "realtime",
      "workers",
      "database",
      "storage",
      "transcription",
      "ai",
    ]);
    expect(data.counts.accounts).toBeGreaterThan(0);
    expect(data.signUps).toHaveLength(12);
    expect(data.signUps.at(-1).count).toBeGreaterThan(0);
    expect(data.setUp).toEqual({
      email: false,
      transcription: false,
      ai: false,
    });
    expect(typeof data.storageBytes).toBe("number");
  });

  test("system, usage and queues answer, and the overview is in the management API too", async () => {
    const owner = await signIn("owner");
    for (const path of [
      "/system",
      "/usage",
      "/usage?period=2026-01",
      "/jobs/queues",
    ]) {
      const response = await request(`/api/admin${path}`, {
        headers: { cookie: owner.cookie },
      });
      expect(response.status).toBe(200);
    }
    const document = await body(await request("/api/manage/v1/openapi.json"));
    expect(document.paths["/overview"].get.operationId).toBe("overview.get");
  });

  test("account details list devices and sessions without tokens or keys", async () => {
    const owner = await signIn("owner");
    const person = await signIn("user", { strong: false });
    const sessions = await body(
      await request(`/api/admin/accounts/${person.id}/sessions`, {
        headers: { cookie: owner.cookie },
      }),
    );
    expect(sessions.sessions.length).toBeGreaterThan(0);
    expect(Object.keys(sessions.sessions[0])).not.toContain("token");
    const devices = await body(
      await request(`/api/admin/accounts/${person.id}/devices`, {
        headers: { cookie: owner.cookie },
      }),
    );
    expect(devices.devices).toEqual([]);
    const detail = await body(
      await request(`/api/admin/accounts/${person.id}`, {
        headers: { cookie: owner.cookie },
      }),
    );
    expect(detail.hasPassword).toBe(true);
    expect(detail.organizations).toEqual([]);
  });

  test("resetting two-factor is destructive, and audited", async () => {
    const owner = await signIn("owner");
    const person = await signIn("user");
    const response = await request(
      `/api/admin/accounts/${person.id}/reset-two-factor`,
      {
        method: "POST",
        headers: { cookie: owner.cookie },
      },
    );
    expect(response.status).toBe(204);
    expect((await services.accounts.detail(person.id)).twoFactorEnabled).toBe(
      false,
    );
    const [event] = await services.audit.list({
      targetId: person.id,
      limit: 1,
    });
    expect(event?.action).toBe("account.reset_two_factor");
  });

  test("reset-two-factor finds the account by email, ignoring case", async () => {
    const person = await signIn("user");
    expect(await services.accounts.idForEmail(person.email.toUpperCase())).toBe(
      person.id,
    );
    expect(
      await services.accounts.idForEmail(person.email.replace("@", "_@")),
    ).toBeUndefined();
    expect(await services.accounts.idForEmail("%")).toBeUndefined();
  });

  test("the audit log names the people in it", async () => {
    const owner = await signIn("owner");
    const log = await body(
      await request("/api/admin/audit?limit=20", {
        headers: { cookie: owner.cookie },
      }),
    );
    const created = log.events.find(
      (event: { action: string; targetId: string }) =>
        event.action === "account.create" && event.targetId === owner.id,
    );
    expect(log.names[created.targetId]).toBe(owner.email);
  });

  test("support can read the dashboard but change nothing", async () => {
    const support = await signIn("support");
    expect(
      (
        await request("/api/admin/overview", {
          headers: { cookie: support.cookie },
        })
      ).status,
    ).toBe(200);
    const write = await request(`/api/admin/accounts/${support.id}/sign-out`, {
      method: "POST",
      headers: { cookie: support.cookie },
    });
    expect(write.status).toBe(403);
  });
});

describe("what each role sees", () => {
  test("pages follow the role's scopes", () => {
    const ids = (role: ConstructorParameters<typeof Access>[0]) =>
      new Access(role).pages().map((page) => page.id);
    expect(ids("owner")).toEqual(PAGES.map((page) => page.id));
    expect(ids("admin")).toEqual(PAGES.map((page) => page.id));
    expect(ids("support")).toEqual([
      "home",
      "people",
      "organizations",
      "moderation",
      "plans",
      "insights",
      "activity",
      "system",
      "services",
      "settings",
    ]);
    expect(ids("billing")).toEqual([
      "home",
      "people",
      "organizations",
      "plans",
      "insights",
    ]);
  });

  test("locked actions name the least powerful role that can take them", () => {
    expect(roleFor("entitlements:write")).toBe("billing");
    expect(roleFor("accounts:write")).toBe("admin");
    expect(roleFor("admins:manage")).toBe("owner");
    expect(new Access("support").can("accounts:write")).toBe(false);
  });
});

describe("design tokens", () => {
  test("tokens.css carries every colour in tokens.json, light and dark", async () => {
    const tokens = await Bun.file(
      "docs/admin-design-system/tokens.json",
    ).json();
    const css = (await Bun.file("src/admin/client/styles/tokens.css").text())
      .toLowerCase()
      .replace(/:\s+/g, ":");
    const [light, dark] = css.split("@media (prefers-color-scheme:dark)");
    for (const token of tokens.color.tokens as Array<{
      name: string;
      value: { light: string; dark: string };
    }>) {
      expect(light).toContain(
        `--${token.name}:${token.value.light.toLowerCase()}`,
      );
      expect(dark).toContain(
        `--${token.name}:${token.value.dark.toLowerCase()}`,
      );
    }
  });
});

describe("UUIDv7 bounds", () => {
  test("ids made from a moment on sort at or after its floor", () => {
    const at = Date.now();
    const id = Bun.randomUUIDv7("hex", at + 1);
    expect(id >= uuidv7Floor(at)).toBe(true);
    expect(Bun.randomUUIDv7("hex", at - 1) < uuidv7Floor(at)).toBe(true);
  });
});
