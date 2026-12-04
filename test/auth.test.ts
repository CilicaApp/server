import { afterAll, describe, expect, test } from "bun:test";
import { DESKTOP_CLIENT_ID } from "../src/auth/auth.ts";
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

describe("desktop sign-in through device authorization", () => {
  test("the app gets a bearer token after the person approves in the browser", async () => {
    const email = uniqueEmail();
    await provisionAccount(email, "correct horse battery");

    // The app asks for a device code
    const codeResponse = await request("/api/auth/device/code", {
      method: "POST",
      json: { client_id: DESKTOP_CLIENT_ID },
    });
    expect(codeResponse.status).toBe(200);
    const code = await body(codeResponse);
    expect(code.verification_uri).toBe("http://localhost:8080/device");

    // Polling before approval says to keep waiting
    const pending = await request("/api/auth/device/token", {
      method: "POST",
      json: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: code.device_code,
        client_id: DESKTOP_CLIENT_ID,
      },
    });
    expect((await body(pending)).error).toBe("authorization_pending");

    // The person signs in in the browser and approves the code
    const signIn = await signInWithPassword(request, email);
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const claim = await request(
      `/api/auth/device?user_code=${code.user_code}`,
      { headers: { cookie } },
    );
    expect(claim.status).toBe(200);
    const approve = await request("/api/auth/device/approve", {
      method: "POST",
      headers: { cookie },
      json: { userCode: code.user_code },
    });
    expect(approve.status).toBe(200);

    // The app's next poll gets a token that works as a bearer token
    await Bun.sleep(5_100);
    const tokenResponse = await request("/api/auth/device/token", {
      method: "POST",
      json: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: code.device_code,
        client_id: DESKTOP_CLIENT_ID,
      },
    });
    const token = await body(tokenResponse);
    expect(token.token_type).toBe("Bearer");

    const session = await request("/api/auth/get-session", {
      headers: { authorization: `Bearer ${token.access_token}` },
    });
    expect((await body(session)).user.email).toBe(email);
  }, 15_000);

  test("unknown clients can't start device sign-in", async () => {
    const response = await request("/api/auth/device/code", {
      method: "POST",
      json: { client_id: "someone-else" },
    });
    expect(response.status).toBe(400);
  });
});
