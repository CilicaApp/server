/**
 * The client side of OPAQUE passwords (`OpaquePasswords`), the way the sign-up, reset and sign-in
 * pages do it, for tests that need an account with a password or a password sign-in.
 */
import * as opaque from "@serenity-kit/opaque";

/** The harness's `request`: a path under the test server, JSON in `json`. */
type Request = (
  path: string,
  init?: RequestInit & { json?: unknown },
) => Promise<Response> | Response;

/** The password most tests use. */
export const TEST_PASSWORD = "correct horse battery";

/**
 * Registers a password with the server and returns what a client sends in its place (to
 * `/sign-up/email`, `/reset-password` or `Accounts.provision`), plus the export key it yields.
 */
export async function registerPassword(
  request: Request,
  password: string = TEST_PASSWORD,
): Promise<{ value: string; exportKey: string }> {
  await opaque.ready;
  const start = opaque.client.startRegistration({ password });
  const response = await request("/api/auth/opaque/register", {
    method: "POST",
    json: { registrationRequest: start.registrationRequest },
  });
  if (response.status !== 200)
    throw new Error(`OPAQUE register failed: ${response.status}`);
  const { registrationId, registrationResponse } = (await response.json()) as {
    registrationId: string;
    registrationResponse: string;
  };
  const finished = opaque.client.finishRegistration({
    clientRegistrationState: start.clientRegistrationState,
    registrationResponse,
    password,
  });
  return {
    value: `opaque$v1$${registrationId}$${finished.registrationRecord}`,
    exportKey: finished.exportKey,
  };
}

/**
 * Runs an OPAQUE login and returns the proof the server answered with, or `null` when the password
 * is wrong (whether the client or the server noticed), plus the export key on success.
 */
export async function passwordProof(
  request: Request,
  email: string,
  password: string = TEST_PASSWORD,
): Promise<{ proof: string | null; exportKey: string | null; status: number }> {
  await opaque.ready;

  // First message
  const start = opaque.client.startLogin({ password });
  const started = await request("/api/auth/opaque/login", {
    method: "POST",
    json: { email, startLoginRequest: start.startLoginRequest },
  });
  if (started.status !== 200)
    return { proof: null, exportKey: null, status: started.status };
  const { loginId, loginResponse } = (await started.json()) as {
    loginId: string;
    loginResponse: string;
  };

  // The client finds out on its own when the password is wrong
  const finished = opaque.client.finishLogin({
    clientLoginState: start.clientLoginState,
    loginResponse,
    password,
  });
  if (!finished) return { proof: null, exportKey: null, status: 401 };

  // Last message
  const done = await request("/api/auth/opaque/login/finish", {
    method: "POST",
    json: { loginId, finishLoginRequest: finished.finishLoginRequest },
  });
  if (done.status !== 200)
    return { proof: null, exportKey: null, status: done.status };
  return {
    proof: ((await done.json()) as { proof: string }).proof,
    exportKey: finished.exportKey,
    status: 200,
  };
}

/**
 * Signs in with a password as a client does: OPAQUE login, then Better Auth's `/sign-in/email`
 * with the proof. Returns that response (its `set-auth-token` header holds the session), or the
 * failed OPAQUE response's status as a bare 401/429 response.
 */
export async function signInWithPassword(
  request: Request,
  email: string,
  password: string = TEST_PASSWORD,
  init: RequestInit = {},
): Promise<Response> {
  const { proof, status } = await passwordProof(request, email, password);
  if (!proof) return new Response(null, { status });
  return request("/api/auth/sign-in/email", {
    ...init,
    method: "POST",
    json: { email, password: proof },
  });
}
