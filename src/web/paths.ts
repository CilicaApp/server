/**
 * Paths of the account pages, shared by the server (which serves them) and the browser code (which
 * routes between them). Nothing here may import server-only modules.
 */

/** Every account page the server serves. They're one small app with client-side routes. */
export const PAGE_PATHS = [
  "/signin",
  "/signup",
  "/device",
  "/desktop-sign-in",
  "/forgot-password",
  "/reset-password",
  "/signed-in",
  "/get-the-app",
] as const;
export type PagePath = (typeof PAGE_PATHS)[number];

/**
 * Pages a `next` parameter may send someone back to after signing in. Kept to the pages that make
 * sense as a destination, so a crafted link can't bounce people anywhere else on the origin.
 */
const RETURN_PATHS: ReadonlySet<string> = new Set([
  "/device",
  "/desktop-sign-in",
  "/app",
  "/unlock",
  "/start-over",
]);

/** A placeholder origin to resolve relative paths against. Never contacted. */
const BASE = "https://cilica.invalid";

/** Longest `next` value accepted. Real ones are short; anything longer is someone probing. */
const MAX_NEXT_LENGTH = 512;

/**
 * Returns `value` as a same-origin path when it's a safe place to return to, or `null`.
 *
 * Accepts only a relative path to one of the return pages (with its query, without a fragment).
 * Rejects absolute and protocol-relative URLs (`https://…`, `//host`), backslash tricks (`/\host`,
 * which browsers treat like `//host`), control characters and anything that resolves off-origin.
 */
export function safeNextPath(value: string | null | undefined): string | null {
  // Shape checks before parsing: a single leading slash, no backslashes or control characters
  if (!value || value.length > MAX_NEXT_LENGTH) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;

  // It must still be on the same origin once a URL parser has had its say
  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE || !RETURN_PATHS.has(url.pathname)) return null;
  return url.pathname + url.search;
}

/** Builds `path?next=…`, leaving `next` off when it isn't safe. */
export function withNext(
  path: string,
  next: string | null | undefined,
): string {
  const safe = safeNextPath(next);
  return safe ? `${path}?${new URLSearchParams({ next: safe })}` : path;
}

/** Return pages that are the web build, which unlocks with what a sign-in leaves it. */
const WEB_BUILD_PATHS: ReadonlySet<string> = new Set(["/app", "/unlock"]);

/**
 * Whether signing in on the way to `next` (a value `safeNextPath` let through, or `null`) can end
 * in the web build. No `next` goes to the server's root, which opens the web build for anyone it's
 * open to, so that counts too.
 */
export function mayOpenWebBuild(next: string | null): boolean {
  if (next === null) return true;
  return WEB_BUILD_PATHS.has(new URL(next, BASE).pathname);
}
