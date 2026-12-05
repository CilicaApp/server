/**
 * How a session signed in, recorded on the session when it's made (`session.sign_in_method`), and
 * when (`session.signed_in_at`). What the account has set up says nothing about how this session
 * signed in: someone who reset the password signs in with only that, whatever passkeys the account
 * has. So owner-only actions and the dashboard ask the session, never the account.
 */

/** A password alone; a passkey; or a password and then two-factor (an authenticator or backup code). */
export const SIGN_IN_METHODS = ["password", "passkey", "two-factor"] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];

/** A recorded method, or `password` for one that's missing or unknown (sessions from before). */
export function signInMethodOf(value: unknown): SignInMethod {
  return SIGN_IN_METHODS.includes(value as SignInMethod)
    ? (value as SignInMethod)
    : "password";
}

/** Whether a session signed in with more than a password. */
export function isStrongSignIn(method: SignInMethod): boolean {
  return method !== "password";
}

/** When a session signed in: its recorded time, or for sessions from before, when it was made. */
export function signedInAtOf(session: {
  signedInAt?: Date | string | null;
  createdAt: Date | string;
}): Date {
  return new Date(session.signedInAt ?? session.createdAt);
}

/**
 * The method a brand-new session signed in with, by the Better Auth endpoint that made it.
 * `/sign-in/email` is a password; for an account with two-factor on, a session it makes survives
 * only when the browser is trusted from an earlier two-factor sign-in, so it counts as two-factor.
 * Anything not listed counts as a password.
 */
export function signInMethodFor(
  path: string | undefined,
  twoFactorEnabled: boolean,
): SignInMethod {
  switch (path) {
    case "/passkey/verify-authentication":
      return "passkey";
    case "/two-factor/verify-totp":
    case "/two-factor/verify-backup-code":
      return "two-factor";
    case "/sign-in/email":
      return twoFactorEnabled ? "two-factor" : "password";
    default:
      return "password";
  }
}
