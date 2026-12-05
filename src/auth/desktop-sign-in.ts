import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  sessionMiddleware,
} from "better-auth/api";
import { timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { signedInAtOf, signInMethodOf } from "./sign-in-method.ts";

/**
 * Desktop sign-in by redirect (OAuth authorization code with PKCE, RFC 7636, for native apps as
 * RFC 8252 describes). The app listens on a loopback address and opens `/desktop-sign-in` in the
 * browser. There the person signs in and allows it, and the server sends a one-use code back to
 * the app's listener. The app swaps that code and its PKCE verifier for a session of its own.
 *
 * No code comparison is needed. A link someone else made sends its code to the loopback address
 * of the computer it's opened on, where no app is waiting for it, and the code is useless without
 * the verifier, which never leaves the app that started the sign-in.
 *
 * Better Auth has no built-in flow that turns a browser approval into a separate session for a
 * first-party app (`one-time-token` hands over the browser's own session, and `oauth-provider`
 * issues OAuth tokens rather than sessions). So this plugin adds two endpoints and mints the
 * session through Better Auth's own `createSession`.
 *
 * The app's session is the browser's sign-in carried over, not a new one: it keeps the browser
 * session's sign-in time and method, and ends no later than it would. So an old or password-only
 * browser session can't hand the app a fresher or stronger one.
 */
export function desktopSignIn(options: DesktopSignInOptions): BetterAuthPlugin {
  const codeLifetimeMs = options.codeLifetimeSeconds * 1000;

  return {
    id: "desktop-sign-in",
    endpoints: {
      // ---------- Authorize ---------- //

      /**
       * The signed-in person answers a sign-in request from the `/desktop-sign-in` page. Returns
       * where the page should send the browser: the app's loopback address with a one-use code
       * (allow) or with `error=access_denied` (deny). Nothing is redirected anywhere else.
       */
      desktopSignInAuthorize: createAuthEndpoint(
        "/desktop/authorize",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: z.object({
            client_id: z.string().max(100),
            redirect_uri: z.string().max(200),
            code_challenge: z.string().max(100),
            code_challenge_method: z.string().max(20),
            state: z.string().max(200),
            answer: z.enum(["allow", "deny"]),
          }),
        },
        async (ctx) => {
          const body = ctx.body;

          // Every part of the request is checked before anything is redirected
          if (body.client_id !== options.clientId) {
            throw refusal(
              "DESKTOP_INVALID_CLIENT",
              "This sign-in link isn't from the Cilica app. Start signing in again from the app.",
            );
          }
          const redirect = loopbackRedirect(body.redirect_uri);
          if (!redirect) {
            throw refusal(
              "DESKTOP_INVALID_REDIRECT",
              "This sign-in link doesn't lead back to the Cilica app on this computer. Start signing in again from the app.",
            );
          }
          if (body.code_challenge_method !== "S256") {
            throw refusal(
              "DESKTOP_UNSUPPORTED_CHALLENGE",
              "This version of the Cilica app can't sign in this way. Update the app and try again.",
            );
          }
          if (
            !BASE64URL_43.test(body.code_challenge) ||
            !STATE.test(body.state)
          ) {
            throw refusal(
              "DESKTOP_INVALID_REQUEST",
              "This sign-in link is incomplete. Start signing in again from the Cilica app.",
            );
          }

          // A refusal goes back to the app so it can stop waiting
          redirect.searchParams.set("state", body.state);
          if (body.answer === "deny") {
            redirect.searchParams.set("error", "access_denied");
            return ctx.json({ redirect: redirect.href });
          }

          // A one-use code, stored only as its hash, tied to the person, the challenge, the address
          // and the sign-in it carries over
          const code = randomToken();
          const parent = ctx.context.session.session as SignedInSession;
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: await codeIdentifier(code),
            value: JSON.stringify({
              userId: ctx.context.session.user.id,
              challenge: body.code_challenge,
              redirectUri: body.redirect_uri,
              signInMethod: signInMethodOf(parent.signInMethod),
              signedInAt: signedInAtOf(parent).toISOString(),
              expiresAt: new Date(parent.expiresAt).toISOString(),
            } satisfies PendingCode),
            expiresAt: new Date(Date.now() + codeLifetimeMs),
          });
          redirect.searchParams.set("code", code);
          return ctx.json({ redirect: redirect.href });
        },
      ),

      // ---------- Token ---------- //

      /**
       * The app swaps the code its listener received, with the PKCE verifier, for a session, as
       * OAuth's `{ access_token, token_type, expires_in }`. Errors use OAuth's
       * `{ error, error_description }`, the description written for people.
       */
      desktopSignInToken: createAuthEndpoint(
        "/desktop/token",
        {
          method: "POST",
          body: z.object({
            client_id: z.string().max(100),
            code: z.string().max(100),
            code_verifier: z.string().max(200),
            redirect_uri: z.string().max(200),
          }),
        },
        async (ctx) => {
          const body = ctx.body;
          ctx.setHeader("Cache-Control", "no-store");
          ctx.setHeader("Pragma", "no-cache");
          if (body.client_id !== options.clientId) {
            throw oauthError(
              "invalid_client",
              "Only the Cilica app can sign in this way.",
            );
          }
          if (!VERIFIER.test(body.code_verifier)) {
            throw oauthError(
              "invalid_request",
              "The sign-in request is malformed. Start signing in again.",
            );
          }

          // The code works once: it's gone before anything else is checked, so a wrong verifier burns it
          const row =
            await ctx.context.internalAdapter.consumeVerificationValue(
              await codeIdentifier(body.code),
            );
          const pending = row ? parsePending(row.value) : null;
          if (!pending) {
            throw oauthError(
              "invalid_grant",
              "This sign-in has expired or was already used. Start signing in again.",
            );
          }

          // It must come from the app that started it, to the address it named
          const challenge = await s256(body.code_verifier);
          if (
            pending.redirectUri !== body.redirect_uri ||
            !sameText(challenge, pending.challenge)
          ) {
            throw oauthError(
              "invalid_grant",
              "This sign-in didn't come from this app. Start signing in again.",
            );
          }

          // A suspended account gets no new session
          const user = await ctx.context.internalAdapter.findUserById(
            pending.userId,
          );
          if (!user) {
            throw oauthError(
              "invalid_grant",
              "This account no longer exists. Sign in with another account.",
            );
          }
          if (isSuspended(user as SuspendableUser)) {
            throw oauthError(
              "access_denied",
              "This account is suspended. Contact the server's admin.",
            );
          }

          // The app's own session, carrying over the browser's sign-in: its time (Better Auth's own
          // freshness checks read `createdAt`), its method, and no later end
          const signedInAt = new Date(pending.signedInAt);
          const expiresAt = new Date(
            Math.min(
              Date.now() + ctx.context.sessionConfig.expiresIn * 1000,
              new Date(pending.expiresAt).getTime(),
            ),
          );
          const session = await ctx.context.internalAdapter.createSession(
            user.id,
            false,
            {
              signInMethod: pending.signInMethod,
              signedInAt,
              createdAt: signedInAt,
              expiresAt,
            },
            true,
          );
          if (!session) {
            throw new APIError("INTERNAL_SERVER_ERROR", {
              error: "server_error",
              error_description:
                "Couldn't finish signing in. Try again, and if it keeps happening, contact the server's admin.",
            });
          }
          ctx.context.setNewSession({ session, user });
          const expiresIn = Math.floor(
            (new Date(session.expiresAt).getTime() - Date.now()) / 1000,
          );
          if (ctx.context.options.secondaryStorage) {
            await ctx.context.secondaryStorage?.set(
              session.token,
              JSON.stringify({ user, session }),
              expiresIn,
            );
          }
          return ctx.json({
            access_token: session.token,
            token_type: "Bearer",
            expires_in: expiresIn,
          });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

/** How the plugin is configured. */
export interface DesktopSignInOptions {
  /** The only client id accepted: the desktop app's. */
  clientId: string;
  /** How long a code waits for the app to swap it. The app swaps it at once, so keep it short. */
  codeLifetimeSeconds: number;
}

// ---------- Checks ---------- //

/** What is kept for a code until the app swaps it: the request, and the sign-in it carries over. */
interface PendingCode {
  userId: string;
  challenge: string;
  redirectUri: string;
  signInMethod: string;
  /** ISO time the browser session signed in. */
  signedInAt: string;
  /** ISO time the browser session ends. */
  expiresAt: string;
}

/** The fields of the browser's session the app's session carries over. */
interface SignedInSession {
  signInMethod?: string | null;
  signedInAt?: Date | string | null;
  createdAt: Date | string;
  expiresAt: Date | string;
}

/** An S256 challenge: a base64url SHA-256, without padding. */
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;

/** A PKCE verifier (RFC 7636 §4.1). */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** The app's `state`: opaque to the server, but kept to URL-safe characters. */
const STATE = /^[A-Za-z0-9._~-]{16,128}$/;

/**
 * The app's listener, when `value` is one: exactly `http://127.0.0.1:<port>/callback` or
 * `http://[::1]:<port>/callback`, with nothing else. `localhost` is refused because it can resolve
 * elsewhere (RFC 8252 §8.3). Returns `null` for anything else.
 */
export function loopbackRedirect(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return null;
  if (!url.port || url.pathname !== "/callback") return null;
  if (url.search || url.hash || url.username || url.password) return null;
  // Only the canonical form, so no credentials, query, fragment or odd spelling gets through
  if (url.href !== value) return null;
  return url;
}

/** Reads a stored code back, or `null` when it isn't one of ours. */
function parsePending(value: string): PendingCode | null {
  try {
    const parsed = JSON.parse(value) as Partial<PendingCode>;
    if (
      typeof parsed.userId === "string" &&
      typeof parsed.challenge === "string" &&
      typeof parsed.redirectUri === "string" &&
      typeof parsed.signInMethod === "string" &&
      !Number.isNaN(Date.parse(parsed.signedInAt ?? "")) &&
      !Number.isNaN(Date.parse(parsed.expiresAt ?? ""))
    ) {
      return parsed as PendingCode;
    }
  } catch {
    // Fall through
  }
  return null;
}

/** The admin plugin's suspension fields, which Better Auth's base user type doesn't name. */
interface SuspendableUser {
  banned?: boolean | null;
  banExpires?: Date | string | null;
}

/** Whether the admin plugin's suspension applies to this person now. */
function isSuspended(user: SuspendableUser): boolean {
  if (!user.banned) return false;
  return !user.banExpires || new Date(user.banExpires).getTime() > Date.now();
}

/** Compares two strings in constant time. */
function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// ---------- Values ---------- //

/** 32 random bytes, base64url. */
function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
    "base64url",
  );
}

/** The PKCE S256 transform: base64url(SHA-256(verifier)). */
async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return Buffer.from(digest).toString("base64url");
}

/** Where a code is stored: its hash, so a database read can't be replayed as a code. */
async function codeIdentifier(code: string): Promise<string> {
  return `desktop-sign-in:${await s256(code)}`;
}

// ---------- Errors ---------- //

/** A refusal the sign-in page shows as-is. */
function refusal(code: string, message: string): APIError {
  return new APIError("BAD_REQUEST", { code, message });
}

/** An OAuth-style error for the app (RFC 6749 §5.2). */
function oauthError(error: string, description: string): APIError {
  const status = error === "access_denied" ? "FORBIDDEN" : "BAD_REQUEST";
  return new APIError(status, { error, error_description: description });
}
