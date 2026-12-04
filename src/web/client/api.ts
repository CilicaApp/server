/**
 * Talks to the server from the account pages: Better Auth under `/api/auth` and the public
 * capabilities document. Plain `fetch`, same origin, cookies only. Every failure becomes an
 * `ApiError` whose message is written for people.
 *
 * Passwords never leave the browser: signing in and choosing a password run OPAQUE (RFC 9807)
 * against `/api/auth/opaque/*`, and Better Auth only ever sees a one-time proof or a registration.
 */
import * as opaque from "@serenity-kit/opaque";
import { startAuthentication, WebAuthnError } from "@simplewebauthn/browser";
import { mayOpenWebBuild } from "../paths.ts";
import type { PasswordRules } from "./password-rules.ts";

// ---------- Types ---------- //

/** The parts of the capabilities document the pages use. */
export interface Capabilities {
  name: string;
  signIn: {
    password: boolean;
    passkey: boolean;
    passwordRules?: PasswordRules;
  };
  signUp: "open" | "invite" | "domains" | "closed";
  links: { privacy?: string; support?: string };
}

/** The signed-in person, as the pages need them. */
export interface SessionUser {
  name: string;
  email: string;
}

/** What a password sign-in leads to. */
export type SignInResult = "signed-in" | "two-factor";

/** A device sign-in request, after it has been looked up (and claimed) by the signed-in person. */
export interface DeviceRequest {
  userCode: string;
  status: "pending" | "approved" | "denied";
  /** False when another account already claimed this code. */
  ownedBySignedInPerson: boolean;
}

/** A failed request, with a message that says what went wrong and what to do next. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    /** The server's own wording, for messages the pages show as-is (the dashboard's validation). */
    readonly serverMessage?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// ---------- Messages ---------- //

/**
 * Better Auth's error codes, in Cilica's voice. Its own messages are terse ("Invalid code"), so
 * the codes people can hit get a sentence that says what to do. Messages from the server's own
 * checks (sign-up policy, turned-off sign-in methods) already read well and pass through as-is.
 */
const MESSAGES: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD:
    "That email and password don't match an account. Check them and try again.",
  INVALID_EMAIL:
    "That doesn't look like an email address. Check it and try again.",
  EMAIL_NOT_VERIFIED:
    "Confirm your email address first. Open the link we emailed you.",
  PASSWORD_NOT_PROTECTED: "This page is out of date. Reload it and try again.",
  TOO_MANY_PASSWORD_ATTEMPTS:
    "Too many sign-in attempts for this account. Wait 15 minutes, or reset your password.",
  USER_ALREADY_EXISTS:
    "There's already an account with this email. Sign in instead.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL:
    "There's already an account with this email. Sign in instead.",
  INVALID_TOKEN:
    "This link has expired or was already used. Ask for a new one.",
  TOKEN_EXPIRED: "This link has expired. Ask for a new one.",
  INVALID_CODE:
    "That code isn't right. Check your authenticator app and try again.",
  INVALID_BACKUP_CODE:
    "That backup code isn't right, or it was already used. Try another one.",
  INVALID_TWO_FACTOR_COOKIE:
    "Your sign-in timed out. Start again with your email and password.",
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE:
    "Too many wrong codes. Start again with your email and password.",
  ACCOUNT_TEMPORARILY_LOCKED:
    "Too many wrong codes, so sign-in is paused for this account. Try again later.",
  AUTH_CANCELLED: "Passkey sign-in was cancelled. Try again when you're ready.",
  AUTHENTICATION_FAILED:
    "That passkey didn't work for this server. Try another way to sign in.",
  PASSKEY_NOT_FOUND:
    "That passkey isn't registered on this server. Try another way to sign in.",
  CHALLENGE_NOT_FOUND: "Passkey sign-in timed out. Try again.",
  // Device authorization
  invalid_request:
    "That code doesn't match a sign-in request. Check the code in the Cilica app and type it again.",
  expired_token:
    "That code has expired. Start signing in again from the Cilica app to get a new one.",
  access_denied: "This sign-in request was denied.",
};

/** Used when nothing more specific is known. */
const GENERIC =
  "Something went wrong on the server. Try again, and if it keeps happening, contact the server's admin.";

// ---------- Requests ---------- //

/** Sends one request and returns its JSON body, or throws an `ApiError`. The dashboard uses it too. */
export async function request<T>(
  path: string,
  init: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
  } = {},
): Promise<T> {
  // Network failures say so, rather than looking like a server error
  let response: Response;
  try {
    response = await fetch(path, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      headers:
        init.body === undefined
          ? undefined
          : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(
      "Couldn't reach the server. Check your connection and try again.",
      0,
      "network",
    );
  }

  const data =
    response.status === 204 ? null : await response.json().catch(() => null);
  if (response.ok) return data as T;

  // Rate limits get their own plain answer, unless it's the per-account password limit
  if (response.status === 429 && data?.code !== "TOO_MANY_PASSWORD_ATTEMPTS") {
    throw new ApiError(
      "Too many attempts. Wait a minute, then try again.",
      429,
      "rate_limited",
    );
  }

  // Better Auth sends { code, message }; device authorization sends { error, error_description };
  // the server's own routes send { error: { code, message } }
  const code: string =
    data?.code ??
    (typeof data?.error === "string" ? data.error : data?.error?.code) ??
    "unknown";
  const serverMessage: string | undefined =
    typeof data?.error === "object" ? data.error.message : data?.message;
  const message =
    MESSAGES[code] ??
    (isWrittenForPeople(serverMessage) ? serverMessage : GENERIC);
  throw new ApiError(message, response.status, code, serverMessage);
}

/** The server's own messages are full sentences; Better Auth's bare ones ("Invalid user") aren't. */
function isWrittenForPeople(message: string | undefined): message is string {
  return (
    !!message && /^[A-Z].*[.!?]$/.test(message.trim()) && message.includes(" ")
  );
}

/** Shorthand for Better Auth endpoints. */
const auth = <T>(path: string, init?: Parameters<typeof request>[1]) =>
  request<T>(`/api/auth${path}`, init);

// ---------- Calls ---------- //

/** The server's public description. */
export function getCapabilities(): Promise<Capabilities> {
  return request<Capabilities>("/.well-known/cilica");
}

/** Whether the web editor opens for the signed-in person, and where to upgrade when it doesn't. */
export interface WebEditorStatus {
  state: "ready" | "off" | "not_installed" | "no_plan";
  upgradeUrl: string | null;
}

/** The web editor's status for the signed-in person. Throws a 401 `ApiError` when signed out. */
export function getWebEditorStatus(): Promise<WebEditorStatus> {
  return request<WebEditorStatus>("/api/v1/web-editor");
}

/** Where the signed-in person's admin dashboard is, or `null` when they aren't an admin. */
export function getHome(): Promise<{ dashboardUrl: string | null }> {
  return request<{ dashboardUrl: string | null }>("/api/v1/home");
}

/** The signed-in person, or `null`. */
export async function getSession(): Promise<SessionUser | null> {
  const data = await auth<{ user: SessionUser } | null>("/get-session");
  return data?.user ?? null;
}

/**
 * Where a password sign-in leaves OPAQUE's export key for the web build, which opens the
 * account's password wrap with it (crypto.md §20). It never goes to the server.
 */
const PASSWORD_UNLOCK_KEY = "cilica.password-unlock";

/**
 * Where a passkey sign-in leaves the passkey's PRF output for the web build, which opens the
 * account's passkey wrap with it (crypto.md §11). It never goes to the server.
 */
const PASSKEY_UNLOCK_KEY = "cilica.passkey-unlock";

/**
 * Leaves a sign-in's secret in this tab's session storage for the web build, which moves it into
 * memory as it starts and ignores one more than two minutes old. Without storage, the web build
 * asks to unlock another way.
 */
function leaveForWebBuild(key: string, value: Record<string, unknown>): void {
  try {
    sessionStorage.setItem(key, JSON.stringify({ ...value, at: Date.now() }));
  } catch {
    // Storage is off in this browser
  }
}

/**
 * Removes any secret a sign-in left that the web build never picked up, as these pages start (a
 * sign-in that ended somewhere else, such as the page pointing to the desktop app), so it doesn't
 * stay where the browser's session restore writes to disk. These pages never use them.
 */
export function clearSignInSecrets(): void {
  try {
    sessionStorage.removeItem(PASSWORD_UNLOCK_KEY);
    sessionStorage.removeItem(PASSKEY_UNLOCK_KEY);
  } catch {
    // Storage is off in this browser
  }
}

/**
 * Proves the password with OPAQUE and returns the one-time proof the server answers with, plus
 * the export key. The password itself never leaves this browser. The proof goes wherever Better
 * Auth asks for a password (signing in, two-factor setup) and works once, for 2 minutes.
 */
export async function passwordProof(
  email: string,
  password: string,
): Promise<{ proof: string; exportKey: string }> {
  await opaque.ready;

  // First message: the server answers even for unknown emails, so this says nothing about them
  const start = opaque.client.startLogin({ password });
  const { loginId, loginResponse } = await auth<{
    loginId: string;
    loginResponse: string;
  }>("/opaque/login", {
    method: "POST",
    body: { email, startLoginRequest: start.startLoginRequest },
  });

  // This browser finds out on its own when the password is wrong
  const finished = opaque.client.finishLogin({
    clientLoginState: start.clientLoginState,
    loginResponse,
    password,
  });
  if (!finished)
    throw new ApiError(
      MESSAGES.INVALID_EMAIL_OR_PASSWORD!,
      401,
      "INVALID_EMAIL_OR_PASSWORD",
    );

  // Last message, answered with the proof Better Auth takes in place of the password
  const { proof } = await auth<{ proof: string }>("/opaque/login/finish", {
    method: "POST",
    body: { loginId, finishLoginRequest: finished.finishLoginRequest },
  });
  return { proof, exportKey: finished.exportKey };
}

/**
 * Signs in with an email and password. Two-factor accounts need `verifyTotp` next. When the
 * sign-in can end in the web build (see `mayOpenWebBuild`), the export key is left for it, so the
 * password unlocks notes too, with no second prompt.
 */
export async function signInWithPassword(
  email: string,
  password: string,
  next: string | null = null,
): Promise<SignInResult> {
  const { proof, exportKey } = await passwordProof(email, password);
  const data = await auth<{ twoFactorRedirect?: boolean }>("/sign-in/email", {
    method: "POST",
    body: { email, password: proof },
  });

  // Hand the export key to the web build
  if (mayOpenWebBuild(next))
    leaveForWebBuild(PASSWORD_UNLOCK_KEY, { exportKey });
  return data?.twoFactorRedirect ? "two-factor" : "signed-in";
}

/**
 * Turns a new password into what the server stores in its place: an OPAQUE registration record,
 * sent wherever Better Auth takes a password (sign-up, reset, first-run setup).
 */
export async function protectPassword(password: string): Promise<string> {
  await opaque.ready;
  const start = opaque.client.startRegistration({ password });
  const { registrationId, registrationResponse } = await auth<{
    registrationId: string;
    registrationResponse: string;
  }>("/opaque/register", {
    method: "POST",
    body: { registrationRequest: start.registrationRequest },
  });
  const { registrationRecord } = opaque.client.finishRegistration({
    clientRegistrationState: start.clientRegistrationState,
    registrationResponse,
    password,
  });
  return `opaque$v1$${registrationId}$${registrationRecord}`;
}

/** The fixed PRF input every Cilica client asks a passkey to evaluate: SHA-256 of its label. */
async function passkeyPrfInput(): Promise<ArrayBuffer> {
  return crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("cilica/passkey-prf/v1"),
  );
}

/** Unpadded base64url, as the server and the web build write bytes. */
function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** The 32-byte PRF output in a passkey's extension results, if the passkey gave one. */
function prfOutput(results: AuthenticationExtensionsClientOutputs) {
  const first = results.prf?.results?.first;
  if (!first) return null;
  const bytes = ArrayBuffer.isView(first)
    ? new Uint8Array(first.buffer, first.byteOffset, first.byteLength)
    : new Uint8Array(first);
  return bytes.byteLength === 32 ? bytes : null;
}

/**
 * Signs in with a passkey through the browser's WebAuthn prompt. When the sign-in can end in the
 * web build (see `mayOpenWebBuild`), the same touch also asks the passkey for its PRF output and
 * leaves it for the web build, so unlocking needs no second touch. Better Auth only ever gets
 * the assertion, without extension results.
 */
export async function signInWithPasskey(
  next: string | null = null,
): Promise<void> {
  const options = await auth<
    Parameters<typeof startAuthentication>[0]["optionsJSON"]
  >("/passkey/generate-authenticate-options");
  const unlocks = mayOpenWebBuild(next);

  // SimpleWebAuthn passes extensions through untouched, so the PRF input can be raw bytes
  const optionsJSON = unlocks
    ? {
        ...options,
        extensions: {
          ...options.extensions,
          prf: { eval: { first: await passkeyPrfInput() } },
        },
      }
    : options;

  // The browser's prompt; closing it is a cancellation, not an error
  let response: Awaited<ReturnType<typeof startAuthentication>>;
  try {
    response = await startAuthentication({ optionsJSON });
  } catch (error) {
    const code = error instanceof WebAuthnError ? error.code : "AUTH_CANCELLED";
    // A page served at an address other than the server's public one can't use its passkeys
    const wrongAddress =
      code === "ERROR_INVALID_RP_ID" || code === "ERROR_INVALID_DOMAIN";
    throw new ApiError(
      wrongAddress
        ? `Passkeys for this server only work at ${options.rpId ?? "its public address"}, and this page is at ${location.hostname}. Open the server's public address and sign in there.`
        : MESSAGES.AUTH_CANCELLED!,
      400,
      code,
    );
  }

  // The PRF output stays in this browser; the server gets the assertion alone
  const { clientExtensionResults, ...body } = response;
  await auth("/passkey/verify-authentication", {
    method: "POST",
    body: { response: body },
  });

  // Hand it to the web build once signed in
  const prf = unlocks ? prfOutput(clientExtensionResults) : null;
  if (prf)
    leaveForWebBuild(PASSKEY_UNLOCK_KEY, {
      credentialId: response.id,
      prf: base64url(prf),
    });
}

/** Finishes a two-factor sign-in with a code from an authenticator app. */
export async function verifyTotp(
  code: string,
  trustDevice: boolean,
): Promise<void> {
  await auth("/two-factor/verify-totp", {
    method: "POST",
    body: { code, trustDevice },
  });
}

/** Finishes a two-factor sign-in with a one-time backup code. */
export async function verifyBackupCode(code: string): Promise<void> {
  await auth("/two-factor/verify-backup-code", {
    method: "POST",
    body: { code },
  });
}

/** Creates an account. The person confirms their email before they can sign in. */
export async function signUp(input: {
  name: string;
  email: string;
  password: string;
  callbackURL: string;
}): Promise<void> {
  const password = await protectPassword(input.password);
  await auth("/sign-up/email", {
    method: "POST",
    body: { ...input, password },
  });
}

/** Sends the email confirmation link again. */
export async function resendConfirmation(
  email: string,
  callbackURL: string,
): Promise<void> {
  await auth("/send-verification-email", {
    method: "POST",
    body: { email, callbackURL },
  });
}

/** Emails a password reset link, if there's an account for this email. */
export async function requestPasswordReset(email: string): Promise<void> {
  await auth("/request-password-reset", {
    method: "POST",
    body: { email, redirectTo: "/reset-password" },
  });
}

/**
 * Sets a new password with the token from a reset link (or an admin's invite). Signs the account
 * out everywhere; it doesn't sign anyone in.
 */
export async function resetPassword(
  token: string,
  newPassword: string,
): Promise<void> {
  await auth("/reset-password", {
    method: "POST",
    body: { token, newPassword: await protectPassword(newPassword) },
  });
}

/** Signs out of this browser. */
export async function signOut(): Promise<void> {
  await auth("/sign-out", { method: "POST", body: {} });
}

/** Looks up a device sign-in request and claims it for the signed-in person. */
export async function claimDeviceCode(
  userCode: string,
): Promise<DeviceRequest> {
  const data = await auth<{
    status: DeviceRequest["status"];
    client_id?: string;
  }>(`/device?${new URLSearchParams({ user_code: userCode })}`);
  return {
    userCode,
    status: data.status,
    ownedBySignedInPerson: data.client_id !== undefined,
  };
}

/** Approves or denies a claimed device sign-in request. */
export async function answerDeviceCode(
  userCode: string,
  answer: "approve" | "deny",
): Promise<void> {
  await auth(`/device/${answer}`, { method: "POST", body: { userCode } });
}

/** The parameters the desktop app puts in a `/desktop-sign-in` link. */
export interface DesktopSignInRequest {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
}

/**
 * Answers a sign-in request from the desktop app. Returns where to send the browser next: the
 * app's own loopback address, which the server has checked.
 */
export async function answerDesktopSignIn(
  request: DesktopSignInRequest,
  answer: "allow" | "deny",
): Promise<string> {
  const data = await auth<{ redirect: string }>("/desktop/authorize", {
    method: "POST",
    body: { ...request, answer },
  });
  return data.redirect;
}
