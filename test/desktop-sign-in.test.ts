import { afterAll, describe, expect, test } from "bun:test";
import { DESKTOP_CLIENT_ID } from "../src/auth/auth.ts";
import { loopbackRedirect } from "../src/auth/desktop-sign-in.ts";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { safeNextPath } from "../src/web/paths.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";

// Capture everything the server writes, at the most verbose level
const lines: string[] = [];
const write = process.stdout.write.bind(process.stdout);
const writeErr = process.stderr.write.bind(process.stderr);
const capture =
  (original: typeof process.stdout.write) =>
  (chunk: string | Uint8Array, ...rest: unknown[]) => {
    lines.push(
      typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
    );
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  };
process.stdout.write = capture(write) as typeof process.stdout.write;
process.stderr.write = capture(writeErr) as typeof process.stderr.write;

const server = await createTestServer({ CILICA_LOG_LEVEL: "debug" });
const { services, request } = server;
afterAll(async () => {
  process.stdout.write = write;
  process.stderr.write = writeErr;
  server.app.pages.stop();
  await services.close();
});

const PASSWORD = "correct horse battery";
const REDIRECT = "http://127.0.0.1:53682/callback";

// ---------- Helpers ---------- //

/** A verified account, signed in in a browser: its id and session cookie. */
async function browserPerson() {
  const email = uniqueEmail("desktop");
  const user = await services.accounts.provision(
    {
      email,
      name: "Test person",
      password: (await registerPassword(request, PASSWORD)).value,
    },
    SYSTEM,
  );
  const signIn = await signInWithPassword(request, email, PASSWORD);
  expect(signIn.status).toBe(200);
  const cookie = signIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return { id: user.id, email, cookie };
}

/** What the app makes before opening the page: a verifier, its S256 challenge and a state. */
async function pkce() {
  const verifier = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64url");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: Buffer.from(digest).toString("base64url"),
    state: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
      "base64url",
    ),
  };
}

/** The page answering a request, as the person's browser. */
function authorize(
  cookie: string,
  fields: Record<string, string>,
  answer: "allow" | "deny" = "allow",
) {
  return request("/api/auth/desktop/authorize", {
    method: "POST",
    headers: { cookie },
    json: {
      client_id: DESKTOP_CLIENT_ID,
      redirect_uri: REDIRECT,
      code_challenge_method: "S256",
      ...fields,
      answer,
    },
  });
}

/** Allows a request and returns the code the app's listener would receive. */
async function allowedCode(cookie: string, challenge: string, state: string) {
  const response = await authorize(cookie, {
    code_challenge: challenge,
    state,
  });
  expect(response.status).toBe(200);
  const redirect = new URL((await body(response)).redirect);
  expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
  expect(redirect.searchParams.get("state")).toBe(state);
  return redirect.searchParams.get("code")!;
}

/** The app swapping a code for a session. */
function swap(fields: Record<string, string>) {
  return request("/api/auth/desktop/token", {
    method: "POST",
    json: { client_id: DESKTOP_CLIENT_ID, redirect_uri: REDIRECT, ...fields },
  });
}

// ---------- Flow ---------- //

describe("desktop sign-in by redirect", () => {
  test("the app gets its own working session after the person allows it", async () => {
    const person = await browserPerson();
    const { verifier, challenge, state } = await pkce();

    const code = await allowedCode(person.cookie, challenge, state);
    const response = await swap({ code, code_verifier: verifier });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const token = await body(response);
    expect(token.token_type).toBe("Bearer");
    expect(token.expires_in).toBeGreaterThan(0);

    // A bearer session of its own, not the browser's
    const session = await body(
      await request("/api/auth/get-session", {
        headers: { authorization: `Bearer ${token.access_token}` },
      }),
    );
    expect(session.user.email).toBe(person.email);
    const browser = await body(
      await request("/api/auth/get-session", {
        headers: { cookie: person.cookie },
      }),
    );
    expect(session.session.id).not.toBe(browser.session.id);
  });

  test("the app's session carries over the browser's sign-in, never a fresher or stronger one", async () => {
    // A browser session that signed in hours ago
    const person = await browserPerson();
    const signedInAt = new Date(Date.now() - 5 * 60 * 60 * 1000);
    await services.db.sql`
      UPDATE session SET signed_in_at = ${signedInAt}
      WHERE user_id = ${person.id}`;

    const { verifier, challenge, state } = await pkce();
    const code = await allowedCode(person.cookie, challenge, state);
    const token = await body(await swap({ code, code_verifier: verifier }));

    // Read the rows before anything uses the app's session (using one can move its end on)
    const [app] = await services.db.sql`
      SELECT sign_in_method, signed_in_at, created_at, expires_at FROM session
      WHERE token = ${token.access_token}`;
    const [browser] = await services.db.sql`
      SELECT expires_at FROM session
      WHERE user_id = ${person.id} AND token <> ${token.access_token}`;
    expect(app.sign_in_method).toBe("password");
    expect(new Date(app.signed_in_at).getTime()).toBe(signedInAt.getTime());
    expect(new Date(app.created_at).getTime()).toBe(signedInAt.getTime());
    expect(new Date(app.expires_at).getTime()).toBeLessThanOrEqual(
      new Date(browser.expires_at).getTime(),
    );
  });

  test("the app's session ends no later than the browser's", async () => {
    // A browser session ending in an hour, whose answer doesn't move that on (a refresh would)
    const person = await browserPerson();
    const endsAt = new Date(Date.now() + 60 * 60 * 1000);
    await services.db.sql`
      UPDATE session SET expires_at = ${endsAt} WHERE user_id = ${person.id}`;
    const { verifier, challenge, state } = await pkce();
    const code = await allowedCode(person.cookie, challenge, state);
    await services.db.sql`
      UPDATE verification
      SET value = jsonb_set(value::jsonb, '{expiresAt}', to_jsonb(${endsAt.toISOString()}::text))::text
      WHERE identifier LIKE 'desktop-sign-in:%'`;

    const token = await body(await swap({ code, code_verifier: verifier }));
    expect(token.expires_in).toBeLessThanOrEqual(60 * 60);
  });

  test("a stronger browser sign-in carries over as it is", async () => {
    const person = await browserPerson();
    await services.db.sql`
      UPDATE session SET sign_in_method = 'passkey' WHERE user_id = ${person.id}`;
    const { verifier, challenge, state } = await pkce();
    const code = await allowedCode(person.cookie, challenge, state);
    const token = await body(await swap({ code, code_verifier: verifier }));
    const [app] = await services.db.sql`
      SELECT sign_in_method, expires_at FROM session
      WHERE token = ${token.access_token}`;
    expect(app.sign_in_method).toBe("passkey");
    // A browser session with its full life ahead hands over a full life
    expect(token.expires_in).toBeGreaterThan(29 * 24 * 60 * 60);
  });

  test("cancelling sends the app access_denied and no code", async () => {
    const person = await browserPerson();
    const { challenge, state } = await pkce();
    const response = await authorize(
      person.cookie,
      { code_challenge: challenge, state },
      "deny",
    );
    const redirect = new URL((await body(response)).redirect);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe(state);
    expect(redirect.searchParams.has("code")).toBe(false);
  });

  test("a code works once, and only with the app's own verifier", async () => {
    const person = await browserPerson();
    const { verifier, challenge, state } = await pkce();

    // Someone else's verifier is refused, and burns the code
    const stolen = await allowedCode(person.cookie, challenge, state);
    const other = await pkce();
    const wrong = await swap({ code: stolen, code_verifier: other.verifier });
    expect(wrong.status).toBe(400);
    expect((await body(wrong)).error).toBe("invalid_grant");
    const after = await swap({ code: stolen, code_verifier: verifier });
    expect((await body(after)).error).toBe("invalid_grant");

    // A used code can't be used again
    const code = await allowedCode(person.cookie, challenge, state);
    expect((await swap({ code, code_verifier: verifier })).status).toBe(200);
    const again = await swap({ code, code_verifier: verifier });
    expect(again.status).toBe(400);
    expect((await body(again)).error_description).toMatch(/^This sign-in/);
  });

  test("the code must be swapped for the address it was sent to", async () => {
    const person = await browserPerson();
    const { verifier, challenge, state } = await pkce();
    const code = await allowedCode(person.cookie, challenge, state);
    const response = await swap({
      code,
      code_verifier: verifier,
      redirect_uri: "http://127.0.0.1:1/callback",
    });
    expect((await body(response)).error).toBe("invalid_grant");
  });

  test("an expired code is refused", async () => {
    const person = await browserPerson();
    const { verifier, challenge, state } = await pkce();
    const code = await allowedCode(person.cookie, challenge, state);

    // Age the stored code past its minute
    await services.db.sql`
      UPDATE verification SET expires_at = '2000-01-01'
      WHERE identifier LIKE 'desktop-sign-in:%'`;
    const response = await swap({ code, code_verifier: verifier });
    expect((await body(response)).error).toBe("invalid_grant");
  });

  test("an account suspended before the swap gets no session", async () => {
    const person = await browserPerson();
    const { verifier, challenge, state } = await pkce();
    const code = await allowedCode(person.cookie, challenge, state);
    await services.accounts.suspend(person.id, "Testing", SYSTEM);
    const response = await swap({ code, code_verifier: verifier });
    expect(response.status).toBe(403);
    expect((await body(response)).error).toBe("access_denied");
  });

  // ---------- Refusals ---------- //

  test("answering needs a signed-in person", async () => {
    const { challenge, state } = await pkce();
    const response = await authorize("", { code_challenge: challenge, state });
    expect(response.status).toBe(401);
  });

  test("only the desktop app, S256 and a loopback listener are accepted", async () => {
    const person = await browserPerson();
    const { challenge, state } = await pkce();
    const refused = async (fields: Record<string, string>, code: string) => {
      const response = await authorize(person.cookie, {
        code_challenge: challenge,
        state,
        ...fields,
      });
      expect(response.status).toBe(400);
      const error = await body(response);
      expect(error.code).toBe(code);
      expect(error.message).toMatch(/^[A-Z].*\.$/);
    };

    await refused({ client_id: "someone-else" }, "DESKTOP_INVALID_CLIENT");
    await refused(
      { redirect_uri: "https://evil.example/callback" },
      "DESKTOP_INVALID_REDIRECT",
    );
    await refused(
      { code_challenge_method: "plain" },
      "DESKTOP_UNSUPPORTED_CHALLENGE",
    );
    await refused({ code_challenge: "short" }, "DESKTOP_INVALID_REQUEST");
    await refused({ state: "x" }, "DESKTOP_INVALID_REQUEST");
  });

  test("the token endpoint refuses other clients and malformed verifiers", async () => {
    const wrongClient = await swap({
      client_id: "someone-else",
      code: "x",
      code_verifier: "a".repeat(43),
    });
    expect((await body(wrongClient)).error).toBe("invalid_client");
    const badVerifier = await swap({ code: "x", code_verifier: "short" });
    expect((await body(badVerifier)).error).toBe("invalid_request");
  });
});

// ---------- Addresses ---------- //

describe("loopback redirect addresses", () => {
  test("only the app's listener on an IP loopback address is accepted", () => {
    expect(loopbackRedirect("http://127.0.0.1:53682/callback")?.port).toBe(
      "53682",
    );
    expect(loopbackRedirect("http://[::1]:53682/callback")).not.toBeNull();

    const refused = [
      "https://127.0.0.1:53682/callback",
      "http://localhost:53682/callback",
      "http://127.0.0.1/callback",
      "http://127.0.0.1:53682/other",
      "http://127.0.0.1:53682/callback?x=1",
      "http://127.0.0.1:53682/callback#x",
      "http://user@127.0.0.1:53682/callback",
      "http://10.0.0.1:53682/callback",
      "http://127.0.0.1.evil.example:53682/callback",
      "http://2130706433:53682/callback",
      "http://127.1:53682/callback",
      "cilica://callback",
      "not a url",
    ];
    for (const value of refused) expect(loopbackRedirect(value)).toBeNull();
  });

  test("the page is served and is somewhere sign-in may return to", async () => {
    const page = await request("/desktop-sign-in?client_id=cilica-desktop");
    expect(page.status).toBe(200);
    const next = `/desktop-sign-in?${new URLSearchParams({
      client_id: DESKTOP_CLIENT_ID,
      redirect_uri: REDIRECT,
    })}`;
    expect(safeNextPath(next)).toBe(next);
  });
});

// ---------- Privacy ---------- //

test("codes, verifiers, challenges and states never reach a log line", async () => {
  const person = await browserPerson();
  const { verifier, challenge, state } = await pkce();
  const code = await allowedCode(person.cookie, challenge, state);
  const token = await body(await swap({ code, code_verifier: verifier }));

  // A failing swap too, which is where errors would be logged
  await swap({ code, code_verifier: verifier });

  const output = lines.join("");
  for (const secret of [code, verifier, challenge, state, token.access_token])
    expect(output).not.toContain(secret);
});
