/**
 * Talks to the server from the account pages: Better Auth under `/api/auth` and the public
 * capabilities document. Plain `fetch`, same origin, cookies only. Every failure becomes an
 * `ApiError` whose message is written for people.
 */
import { startAuthentication, WebAuthnError } from "@simplewebauthn/browser";

// ---------- Types ---------- //

/** The parts of the capabilities document the pages use. */
export interface Capabilities {
  name: string;
  signIn: { password: boolean; magicLink: boolean; passkey: boolean };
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
  PASSWORD_TOO_SHORT: "Use at least 10 characters for your password.",
  PASSWORD_TOO_LONG: "That password is too long. Use 256 characters or fewer.",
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

  // Rate limits get their own plain answer
  if (response.status === 429) {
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

/** Signs in with an email and password. Two-factor accounts need `verifyTotp` next. */
export async function signInWithPassword(
  email: string,
  password: string,
): Promise<SignInResult> {
  const data = await auth<{ twoFactorRedirect?: boolean }>("/sign-in/email", {
    method: "POST",
    body: { email, password },
  });
  return data?.twoFactorRedirect ? "two-factor" : "signed-in";
}

/** Emails a one-time sign-in link that lands on `callbackURL`. */
export async function sendSignInLink(
  email: string,
  callbackURL: string,
  errorCallbackURL: string,
): Promise<void> {
  await auth("/sign-in/magic-link", {
    method: "POST",
    body: { email, callbackURL, errorCallbackURL },
  });
}

/**
 * Where a passkey sign-in leaves the passkey's PRF output for the web build, which reads it once,
 * deletes it and ignores it after 2 minutes (crypto.md §11). It never goes to the server.
 */
const PASSKEY_UNLOCK_KEY = "cilica.passkey-unlock";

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
 * Signs in with a passkey through the browser's WebAuthn prompt. When `next` is the web build
 * (`/app` or `/unlock`), the same touch also asks the passkey for its PRF output and leaves it
 * in this tab's session storage, so unlocking needs no second touch. Better Auth only ever gets
 * the assertion, without extension results.
 */
export async function signInWithPasskey(
  next: string | null = null,
): Promise<void> {
  const options = await auth<
    Parameters<typeof startAuthentication>[0]["optionsJSON"]
  >("/passkey/generate-authenticate-options");
  const unlocks =
    next !== null && (next.startsWith("/app") || next.startsWith("/unlock"));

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

  // Hand it to the web build once signed in. Without storage, it asks for a second touch
  const prf = unlocks ? prfOutput(clientExtensionResults) : null;
  if (prf) {
    try {
      sessionStorage.setItem(
        PASSKEY_UNLOCK_KEY,
        JSON.stringify({
          credentialId: response.id,
          prf: base64url(prf),
          at: Date.now(),
        }),
      );
    } catch {
      // Storage is off in this browser
    }
  }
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
  await auth("/sign-up/email", { method: "POST", body: input });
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

/** Sets a new password with the token from a reset link. Signs the account out everywhere. */
export async function resetPassword(
  token: string,
  newPassword: string,
): Promise<void> {
  await auth("/reset-password", {
    method: "POST",
    body: { token, newPassword },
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
