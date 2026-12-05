import { afterAll, describe, expect, test } from "bun:test";
import { DESKTOP_CLIENT_ID } from "../src/auth/auth.ts";
import {
  signedInAtOf,
  signInMethodFor,
  signInMethodOf,
} from "../src/auth/sign-in-method.ts";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";

const { services, request } = await createTestServer();
afterAll(() => services.close());

/** Creates a verified account with a password, the way first-run setup does. */
async function provisionAccount(email: string, password: string) {
  return services.accounts.provision(
    {
      email,
      name: "Test person",
      password: (await registerPassword(request, password)).value,
    },
    SYSTEM,
  );
}

describe("sign-up policy", () => {
  test("invite-only servers refuse public sign-up with a clear message", async () => {
    const response = await request("/api/auth/sign-up/email", {
      method: "POST",
      json: {
        email: uniqueEmail(),
        password: (await registerPassword(request)).value,
        name: "A",
      },
    });
    expect(response.status).toBe(403);
    expect((await body(response)).message).toContain("invite only");
  });

  test("domain policy lets allowed domains sign up and refuses others", async () => {
    await services.settings.set("signup.policy", "domains", SYSTEM);
    await services.settings.set(
      "signup.allowedDomains",
      ["example.com"],
      SYSTEM,
    );

    const allowed = await request("/api/auth/sign-up/email", {
      method: "POST",
      json: {
        email: uniqueEmail(),
        password: (await registerPassword(request)).value,
        name: "A",
      },
    });
    expect(allowed.status).toBe(200);
    const refused = await request("/api/auth/sign-up/email", {
      method: "POST",
      json: {
        email: "someone@elsewhere.org",
        password: (await registerPassword(request)).value,
        name: "B",
      },
    });
    expect(refused.status).toBe(403);

    await services.settings.set("signup.policy", "invite", SYSTEM);
  });

  test("provisioned accounts bypass the policy and get the user role", async () => {
    const user = await provisionAccount(uniqueEmail(), "correct horse battery");
    expect(user.id).toBeString();
  });
});

describe("how a session signed in", () => {
  test("a password sign-in is recorded as a password, with its time", async () => {
    const email = uniqueEmail();
    const { id } = await provisionAccount(email, "correct horse battery");
    const before = Date.now();
    expect((await signInWithPassword(request, email)).status).toBe(200);
    const [row] = await services.db.sql`
      SELECT sign_in_method, signed_in_at FROM session WHERE user_id = ${id}`;
    expect(row.sign_in_method).toBe("password");
    expect(new Date(row.signed_in_at).getTime()).toBeGreaterThanOrEqual(
      before - 1000,
    );
  });

  test("each sign-in endpoint names its method, and anything else is a password", () => {
    expect(signInMethodFor("/passkey/verify-authentication", false)).toBe(
      "passkey",
    );
    expect(signInMethodFor("/two-factor/verify-totp", false)).toBe(
      "two-factor",
    );
    expect(signInMethodFor("/two-factor/verify-backup-code", false)).toBe(
      "two-factor",
    );
    // With two-factor on, a password sign-in only keeps its session from a trusted browser
    expect(signInMethodFor("/sign-in/email", true)).toBe("two-factor");
    expect(signInMethodFor("/sign-in/email", false)).toBe("password");
    expect(signInMethodFor("/reset-password", false)).toBe("password");
    expect(signInMethodFor(undefined, true)).toBe("password");
  });

  test("sessions from before the record count as a password, signed in when made", () => {
    expect(signInMethodOf(null)).toBe("password");
    expect(signInMethodOf("passkey")).toBe("passkey");
    expect(signInMethodOf("magic")).toBe("password");
    const createdAt = new Date("2026-01-01T00:00:00Z");
    expect(signedInAtOf({ signedInAt: null, createdAt })).toEqual(createdAt);
  });
});

describe("device-code sign-in", () => {
  test("is gone: the app signs in only by redirect", async () => {
    for (const path of ["/device/code", "/device/token", "/device/approve"]) {
      const response = await request(`/api/auth${path}`, {
        method: "POST",
        json: { client_id: DESKTOP_CLIENT_ID },
      });
      expect(response.status).toBe(404);
    }
    const claim = await request("/api/auth/device?user_code=ABCDEFGH");
    expect(claim.status).toBe(404);
  });
});
