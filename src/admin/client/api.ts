/**
 * Talks to the server from the dashboard: the admin API under `/api/admin` (the same operations as
 * the management API) and Better Auth under `/api/auth` for signing in, passkeys and two-factor.
 * Same origin, cookies only. Failures are `ApiError`s whose messages are written for people.
 */
import {
  type RegistrationResponseJSON,
  startRegistration,
  WebAuthnError,
} from "@simplewebauthn/browser";
import type { AdminRole } from "../../auth/roles.ts";
import type { Scope } from "../../manage/scopes.ts";
import {
  ApiError,
  getCapabilities,
  passwordProof,
  protectPassword,
  request,
  signInWithPasskey,
  signInWithPassword,
  signOut,
  verifyBackupCode,
  verifyTotp,
} from "../../web/client/api.ts";

export {
  ApiError,
  getCapabilities,
  signInWithPasskey,
  signInWithPassword,
  signOut,
  verifyBackupCode,
  verifyTotp,
};

// ---------- The signed-in admin ---------- //

/** The signed-in admin, as `GET /api/admin/me` describes them. */
export interface Me {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  scopes: Scope[];
  signedInAt: string;
  /** When the dashboard sign-in ends (12 hours after it started). */
  expiresAt: string;
  /** Until when destructive actions go through without signing in again. */
  freshUntil: string;
  /** How the account can sign in. */
  signIn: { passkeys: number; twoFactor: boolean; password: boolean };
  /** How this session signed in; the dashboard needs a passkey or two-factor. */
  signInMethod: "password" | "passkey" | "two-factor";
  /** The server's name, version and the address apps connect to, for the sidebar's server menu. */
  serverName: string;
  serverVersion: string;
  publicUrl: string;
}

/**
 * Whether an admin has a passkey or two-factor set up. The admin API needs this session to have
 * signed in with one; without either, the dashboard offers to set one up.
 */
export function hasStrongSignIn(me: Me): boolean {
  return me.signIn.passkeys > 0 || me.signIn.twoFactor;
}

/** The signed-in admin, or `null` when nobody is signed in. Non-admins get an `ApiError`. */
export async function getMe(): Promise<Me | null> {
  try {
    return await request<Me>("/api/admin/me");
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

// ---------- Admin API ---------- //

/** What the dashboard does when the server asks for something only a person can give. */
interface Hooks {
  /** Asks the admin to confirm it's them; resolves true once they have. */
  stepUp(): Promise<boolean>;
  /** The sign-in ended or expired. */
  signedOut(message: string): void;
}

let hooks: Hooks | null = null;

/** Connects the dashboard's step-up and sign-in prompts to every admin API call. */
export function connectPrompts(next: Hooks): void {
  hooks = next;
}

type Body = Parameters<typeof request>[1];

/**
 * Calls the admin API. When the server wants a fresh sign-in (`step_up_required`), the admin is
 * asked to confirm it's them and the call is sent once more; an ended sign-in sends them back to
 * the sign-in page.
 */
async function call<T>(path: string, init?: Body): Promise<T> {
  try {
    return await request<T>(`/api/admin${path}`, init);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.code === "step_up_required" && hooks && (await hooks.stepUp()))
      return request<T>(`/api/admin${path}`, init);
    if (error.status === 401) hooks?.signedOut(error.message);
    throw error;
  }
}

/** The admin API by method. Paths are below `/api/admin`. */
export const api = {
  get: <T>(path: string) => call<T>(path),
  post: <T = void>(path: string, body?: unknown) =>
    call<T>(path, { method: "POST", body }),
  put: <T = void>(path: string, body?: unknown) =>
    call<T>(path, { method: "PUT", body }),
  patch: <T = void>(path: string, body?: unknown) =>
    call<T>(path, { method: "PATCH", body }),
  delete: <T = void>(path: string) => call<T>(path, { method: "DELETE" }),
};

/** A path with its query, leaving out empty values. */
export function withQuery(
  path: string,
  query: Record<string, string | number | boolean | undefined | null>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    if (value !== undefined && value !== null && value !== "")
      params.set(key, String(value));
  const text = params.toString();
  return text ? `${path}?${text}` : path;
}

/** The message to show for a failure: the server's own wording when it explains a bad input. */
export function messageOf(error: unknown): string {
  if (error instanceof ApiError)
    return error.code === "bad_request" && error.serverMessage
      ? sentence(error.serverMessage)
      : error.message;
  return "Something went wrong in the dashboard. Reload the page and try again.";
}

/** Capitalises the first letter, for validation messages that start with a field name. */
function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ---------- Setup and sign-in ---------- //

/** Whether this server still needs its first owner. */
export async function setupNeeded(): Promise<boolean> {
  return (await request<{ needed: boolean }>("/api/setup")).needed;
}

/**
 * Creates the owner account with the setup code from the server's log. The password is registered
 * with OPAQUE first, so the server only ever gets the registration.
 */
export async function completeSetup(input: {
  code: string;
  name: string;
  email: string;
  password: string;
}): Promise<void> {
  const password = await protectPassword(input.password);
  await request("/api/setup", {
    method: "POST",
    body: { ...input, password },
  });
}

/** The current session's token and account, used to tidy up after confirming it's you. */
async function currentSession(): Promise<{
  token: string;
  userId: string;
} | null> {
  const data = await request<{
    session: { token: string };
    user: { id: string };
  } | null>("/api/auth/get-session");
  return data ? { token: data.session.token, userId: data.user.id } : null;
}

/** Checks a fresh sign-in is the same admin, then ends the session it replaced. */
export async function finishConfirmation(
  adminId: string,
  previousToken: string | undefined,
): Promise<void> {
  const after = await currentSession();
  if (after?.userId !== adminId) {
    await signOut().catch(() => undefined);
    throw new ApiError(
      "That sign-in belongs to another account, so you've been signed out. Sign in again as yourself.",
      403,
      "wrong_account",
    );
  }
  if (previousToken && previousToken !== after.token)
    await request("/api/auth/revoke-session", {
      method: "POST",
      body: { token: previousToken },
    }).catch(() => undefined);
}

/** The session token before a confirmation starts, so it can be ended once it's replaced. */
export async function sessionToken(): Promise<string | undefined> {
  return (await currentSession())?.token;
}

// ---------- Strong sign-in setup ---------- //

/** What to tell an admin when the browser's passkey prompt fails with `code`. */
function passkeyErrorMessage(code: string, rpId: string | undefined): string {
  switch (code) {
    case "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED":
      return "This passkey is already registered for your account.";
    // The page's address doesn't match the server's public address (CILICA_PUBLIC_URL)
    case "ERROR_INVALID_RP_ID":
    case "ERROR_INVALID_DOMAIN":
      return `Passkeys for this server only work at ${rpId ?? "its public address"}, and this page is at ${location.hostname}. Open the dashboard at the server's public address, or set CILICA_PUBLIC_URL to the address you use, then try again.`;
    default:
      return "Adding a passkey was cancelled. Try again when you're ready.";
  }
}

/** Registers a passkey for the signed-in admin through the browser's prompt. */
export async function addPasskey(name: string): Promise<void> {
  const options = await request<
    Parameters<typeof startRegistration>[0]["optionsJSON"]
  >("/api/auth/passkey/generate-register-options");

  // The browser's prompt; closing it is a cancellation, not an error
  let response: RegistrationResponseJSON;
  try {
    response = await startRegistration({ optionsJSON: options });
  } catch (error) {
    const code = error instanceof WebAuthnError ? error.code : "AUTH_CANCELLED";
    throw new ApiError(passkeyErrorMessage(code, options.rp.id), 400, code);
  }
  const { clientExtensionResults: _, ...body } = response;
  await request("/api/auth/passkey/verify-registration", {
    method: "POST",
    body: { response: body, name },
  });
}

/**
 * Starts two-factor setup: the authenticator app's link and one-time backup codes. The password is
 * proved with OPAQUE, and Better Auth gets the proof in its place.
 */
export async function startTwoFactor(
  email: string,
  password: string,
): Promise<{ totpURI: string; backupCodes: string[] }> {
  const { proof } = await passwordProof(email, password);
  return request("/api/auth/two-factor/enable", {
    method: "POST",
    body: { password: proof, issuer: "Cilica admin" },
  });
}

/** Finishes two-factor setup with the first code from the authenticator app. */
export async function confirmTwoFactor(code: string): Promise<void> {
  await request("/api/auth/two-factor/verify-totp", {
    method: "POST",
    body: { code },
  });
}
