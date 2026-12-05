import { AsyncLocalStorage } from "node:async_hooks";
import { passkey } from "@better-auth/passkey";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { getCurrentDBAdapterAsyncLocalStorage } from "@better-auth/core/context";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq } from "drizzle-orm";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { defaultAc, userAc } from "better-auth/plugins/admin/access";
import { admin, bearer, organization, twoFactor } from "better-auth/plugins";
import type {
  BetterAuthRateLimitStorage,
  GenericEndpointContext,
} from "@better-auth/core";
import type { Config } from "../config.ts";
import { deriveKey } from "../crypto/secret-box.ts";
import type { Database, Db } from "../db/database.ts";
import * as schema from "../db/schema/index.ts";
import type { EmailOutbox } from "../email/outbox.ts";
import type { EmailTemplates } from "../email/templates.ts";
import type { PasskeyUnlock } from "../keys/passkeys.ts";
import type { PasswordUnlock } from "../keys/password-unlock.ts";
import type { Entitlements } from "../plans/entitlements.ts";
import type { Settings } from "../settings/settings.ts";
import { CLIENT_IP_HEADER } from "../http/client-ip.ts";
import type { SignInFactor } from "../account/factor-notice.ts";
import { desktopSignIn } from "./desktop-sign-in.ts";
import { type OpaquePasswords, opaquePasswords } from "./opaque.ts";
import { ADMIN_ROLES } from "./roles.ts";
import {
  isStrongSignIn,
  signInMethodFor,
  signInMethodOf,
} from "./sign-in-method.ts";
import { SignupPolicy } from "./signup-policy.ts";

/** The OAuth client id the desktop app signs in with by redirect. */
export const DESKTOP_CLIENT_ID = "cilica-desktop";

export { ADMIN_ROLES, type AdminRole } from "./roles.ts";

/**
 * Better Auth's view of the admin roles. Its admin endpoints are disabled, so these only need to
 * exist; what each role may do is decided by the server's own admin API. No role can impersonate.
 */
const authRoles = {
  user: userAc,
  owner: defaultAc.newRole({
    user: ["list", "get", "update", "ban", "delete", "set-role"],
    session: ["list", "revoke"],
  }),
  admin: defaultAc.newRole({
    user: ["list", "get", "update", "ban", "delete"],
    session: ["list", "revoke"],
  }),
  support: defaultAc.newRole({ user: ["list", "get"], session: ["list"] }),
  billing: defaultAc.newRole({ user: ["list", "get"] }),
};

/**
 * Marks account creation that bypasses the public sign-up policy: first-run setup, an admin
 * adding someone, or the management API provisioning an account.
 */
const provisioning = new AsyncLocalStorage<true>();

/** Runs `fn` with the sign-up policy lifted for accounts it creates. */
export function asProvisioning<T>(fn: () => Promise<T>): Promise<T> {
  return provisioning.run(true, fn);
}

/** Everything Better Auth needs from the rest of the server. */
export interface AuthDependencies {
  config: Config;
  db: Database;
  settings: Settings;
  outbox: EmailOutbox;
  templates: EmailTemplates;
  /** Passkeys that unlock, so removing one through Better Auth marks the account for a rotation. */
  passkeys: PasskeyUnlock;
  /** OPAQUE: what Better Auth stores and checks in place of passwords. */
  passwords: OpaquePasswords;
  /** The password unlock, removed when the password is reset or changed. */
  passwordUnlock: PasswordUnlock;
  /** Plans, for the seats an organisation may fill. */
  entitlements: Entitlements;
  /**
   * Where sign-in rate limits are counted when the server is clustered, so every node shares one
   * count. Without it, a single node counts in memory.
   */
  rateLimitStore?: BetterAuthRateLimitStorage;
  /**
   * Runs once a new account is saved, however it was made: signing up, first-run setup, the dashboard or the management API. Inside a transaction it waits for the
   * commit.
   */
  onAccountCreated(account: { id: string; email: string }): Promise<void>;
  /**
   * Runs once a session has ended, however it ended: signing out, revoking it, a password reset
   * or change, suspension, removing a device, or an admin signing someone out. Inside a
   * transaction it waits for the commit. Live connections opened with the session close here.
   */
  onSessionEnded(session: { id: string; userId: string }): Promise<void>;
  /**
   * Runs once a passkey is added or two-factor turned on, through Better Auth. An admin's first
   * one is emailed about here (`FactorNotice`).
   */
  onSignInFactorAdded(userId: string, factor: SignInFactor): Promise<void>;
}

/**
 * Builds the Better Auth instance (plan §5).
 *
 * - Passwords never reach the server: Better Auth stores and checks OPAQUE values instead
 *   (`OpaquePasswords`), and the client keeps the export key that unlocks the person's notes.
 * - Email verification is required before a password sign-in works, and confirming an email
 *   doesn't sign anyone in, so every sign-in proves the password.
 * - The desktop app signs in by redirect to a loopback address (`desktopSignIn`) and gets a
 *   bearer token.
 * - Admin roles come from the admin plugin; its HTTP endpoints are disabled because the dashboard
 *   and management API go through the server's own service layer, and impersonation is never offered.
 *   The organisation plugin's endpoints that change an organisation or its members are disabled for
 *   the same reason, so members are only added within the plan's seats.
 * - Telemetry is off. The server never phones home.
 */
export async function createAuth(deps: AuthDependencies) {
  const { config, db, settings, outbox, templates, passkeys, passwords } = deps;
  const publicUrl = config.publicUrl;

  // The instance itself, once built, for hooks that need to know who is signed in
  let instance: SessionLookup | undefined;

  // The dashboard may have its own port, which is another origin on the same site
  const origins = [
    ...new Set([
      publicUrl.origin,
      config.adminOrigin?.origin ?? publicUrl.origin,
    ]),
  ];

  // Better Auth's secrets are derived from the master key, so operators manage one secret
  const secrets = await authSecrets(config.masterKey, config.previousMasterKey);

  const options = {
    appName: "Cilica",
    baseURL: publicUrl.origin,
    basePath: "/api/auth",
    // Bare values from before versions were used open with the key current then
    secret: secrets.legacy,
    secrets: secrets.versions,
    database: drizzleAdapter(db.primary, { provider: "pg", schema }),
    trustedOrigins: origins,
    telemetry: { enabled: false },

    // Sign-in methods
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      // What arrives here is an OPAQUE registration or proof, never a password: the rules people's
      // passwords must meet are checked where they choose them (`auth.password*` settings)
      minPasswordLength: 1,
      maxPasswordLength: 2048,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 60 * 60,
      password: {
        hash: (password) => passwords.hash(password),
        verify: ({ hash, password }) => passwords.verify(hash, password),
      },
      sendResetPassword: async ({ user, url }) => {
        await outbox.send(await templates.resetPassword(user.email, url));
      },
      // The reset link reached this inbox, which confirms the address. The old password's unlock
      // goes, and the keys move on, since whoever knew the old password could have opened them
      onPasswordReset: async ({ user }) => {
        await db.primary
          .update(schema.user)
          .set({ emailVerified: true })
          .where(eq(schema.user.id, user.id));
        await deps.passwordUnlock.remove(user.id, "reset");
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      // Signing in proves the password and hands the client its export key; a link can't
      autoSignInAfterVerification: false,
      expiresIn: 24 * 60 * 60,
      sendVerificationEmail: async ({ user, url }) => {
        await outbox.send(await templates.verifyEmail(user.email, url));
      },
    },

    // Sessions: long-lived for apps and refreshed daily. No cookie cache, so suspending an
    // account or signing it out takes effect on its very next request. Each records how and when
    // it signed in (`databaseHooks.session.create`), which nobody can set from outside
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      cookieCache: { enabled: false },
      additionalFields: {
        signInMethod: { type: "string", required: false, input: false },
        signedInAt: { type: "date", required: false, input: false },
      },
    },

    // Tests sign in many times from one address; everywhere else the limits apply
    rateLimit: {
      enabled: config.env.NODE_ENV !== "test",
      storage: "memory",
      customStorage: deps.rateLimitStore,
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/*": { window: 60, max: 10 },
        "/sign-up/*": { window: 60, max: 5 },
        "/forget-password": { window: 60, max: 3 },
        "/request-password-reset": { window: 60, max: 3 },
        // A password sign-in is two OPAQUE steps, then `/sign-in/email`; storing one is one step
        "/opaque/register": { window: 60, max: 10 },
        "/opaque/login": { window: 60, max: 20 },
        "/opaque/login/finish": { window: 60, max: 20 },
        "/two-factor/*": { window: 60, max: 10 },
        // Redirect sign-in: one answer and one swap per sign-in
        "/desktop/authorize": { window: 60, max: 30 },
        "/desktop/token": { window: 60, max: 10 },
      },
    },

    advanced: {
      cookiePrefix: "cilica",
      useSecureCookies: publicUrl.protocol === "https:",
      // The HTTP app resolves each request's address and hands it over in one header it sets
      // itself (see `ClientAddress`), so Better Auth never reads a client's own headers
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      database: { generateId: () => Bun.randomUUIDv7() },
    },

    // Admin and organisation plugin endpoints that change anything are replaced by the server's
    // own admin API, which checks seats, keeps an owner and audits (`Organizations`)
    disabledPaths: [
      "/admin/impersonate-user",
      "/admin/stop-impersonating",
      "/admin/create-user",
      "/admin/list-users",
      "/admin/set-role",
      "/admin/ban-user",
      "/admin/unban-user",
      "/admin/remove-user",
      "/admin/set-user-password",
      "/admin/update-user",
      "/admin/list-user-sessions",
      "/admin/revoke-user-session",
      "/admin/revoke-user-sessions",
      "/admin/has-permission",
      "/admin/get-user",
      "/organization/create",
      "/organization/update",
      "/organization/delete",
      "/organization/invite-member",
      "/organization/accept-invitation",
      "/organization/reject-invitation",
      "/organization/cancel-invitation",
      "/organization/remove-member",
      "/organization/update-member-role",
      "/organization/leave",
    ],

    plugins: [
      bearer(),
      // How the desktop app signs in
      desktopSignIn({ clientId: DESKTOP_CLIENT_ID, codeLifetimeSeconds: 60 }),
      // Passwords the server never sees
      opaquePasswords(passwords),
      passkey({
        rpID: publicUrl.hostname,
        rpName: "Cilica",
        origin: origins,
      }),
      twoFactor({ issuer: "Cilica" }),
      // Server-side calls that add a member still stop at the plan's seats; no seats quota is
      // unlimited, as in `Organizations.addMember`
      organization({
        allowUserToCreateOrganization: false,
        membershipLimit: async (_user, org) =>
          (await deps.entitlements.forOrganization(org.id)).quotas.seats ??
          Number.POSITIVE_INFINITY,
      }),
      admin({
        defaultRole: "user",
        adminRoles: [...ADMIN_ROLES],
        roles: authRoles,
      }),
    ],

    // Request-level checks, which surface clear errors to the person signing up or in
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // The sign-up policy reveals nothing about who has an account, so say plainly when it refuses
        if (ctx.path === "/sign-up/email" && !provisioning.getStore()) {
          await assertSignupAllowed(settings, String(ctx.body?.email ?? ""));
        }

        // Password sign-in when the admin turned it off
        if (
          (ctx.path === "/sign-in/email" || ctx.path === "/opaque/login") &&
          !(await settings.get("auth.password"))
        ) {
          throw new APIError("FORBIDDEN", {
            message:
              "Signing in with a password is turned off on this server. Use a passkey.",
          });
        }

        // An admin who already has a passkey or two-factor adds another only from a session that
        // signed in with one, so a reset password alone can't enrol its own way to the dashboard
        if (ENROLMENT_PATHS.has(ctx.path ?? "")) {
          const session = await instance?.api.getSession({
            headers: ctx.headers ?? new Headers(),
          });
          if (session) await assertMayEnrol(db, session.user, session.session);
        }

        // A passkey removed here that unlocked the account still means its keys must move on
        if (ctx.path === "/passkey/delete-passkey") {
          // Other hooks' changes (the bearer token) only apply after this one, so ask the full
          // pipeline who is signed in, as every route does
          const session = await instance?.api.getSession({
            headers: ctx.headers ?? new Headers(),
          });
          const id = ctx.body?.id;
          if (session && typeof id === "string")
            await passkeys.beforeRemoval(session.user.id, id);
        }
      }),

      // What follows a request that succeeded
      after: createAuthMiddleware(async (ctx) => {
        const returned = ctx.context.returned;
        const userId = ctx.context.session?.user.id;
        if (!returned || returned instanceof Error || !userId) return;

        // A changed password: the old password's unlock goes, and the keys move on, as after a
        // reset. Whoever else knew the old password (often why it's changed) could have opened
        // them, and so could a server that kept the old wrap and guessed the old password offline.
        // Their device seals the new keys to the new password next
        if (ctx.path === "/change-password")
          await deps.passwordUnlock.remove(userId, "changed");

        // A passkey added
        if (ctx.path === "/passkey/verify-registration")
          await deps.onSignInFactorAdded(userId, "passkey");
      }),
    },

    // Enforce the sign-up policy again wherever an account is created, as defence in depth, and
    // close what a session left open wherever it ends (every path deletes it through Better Auth)
    databaseHooks: {
      session: {
        // How and when each session signed in
        create: {
          before: async (session, context) => ({
            data: await signInRecord(session, context),
          }),
        },
        delete: {
          after: (session) =>
            deps.onSessionEnded({ id: session.id, userId: session.userId }),
        },
      },
      user: {
        create: {
          before: async (user) => {
            if (provisioning.getStore()) return { data: user };
            await assertSignupAllowed(settings, user.email);
            return { data: { ...user, role: "user" } };
          },
          after: (user) =>
            deps.onAccountCreated({ id: user.id, email: user.email }),
        },
        // Two-factor turned on: these endpoints update the account only to do that
        update: {
          after: async (user, context) => {
            if (
              TWO_FACTOR_ON_PATHS.has(context?.path ?? "") &&
              (user as { twoFactorEnabled?: boolean }).twoFactorEnabled
            )
              await deps.onSignInFactorAdded(user.id, "two-factor");
          },
        },
      },
    },
  } satisfies BetterAuthOptions;

  const auth = betterAuth(options);
  instance = auth;
  return auth;
}

/** The part of the Better Auth instance its own hooks use to find the signed-in person. */
interface SessionLookup {
  api: {
    getSession(input: { headers: Headers }): Promise<{
      user: {
        id: string;
        role?: string | null;
        twoFactorEnabled?: boolean | null;
      };
      session: { signInMethod?: string | null };
    } | null>;
  };
}

// ---------- How sessions signed in ---------- //

/** Endpoints that turn two-factor on (and update the account for nothing else). */
const TWO_FACTOR_ON_PATHS = new Set([
  "/two-factor/enable",
  "/two-factor/verify-totp",
  "/two-factor/verify-otp",
]);

/** Endpoints that add a passkey or turn two-factor on. */
const ENROLMENT_PATHS = new Set([
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/two-factor/enable",
]);

/**
 * How and when a session being made signed in. A session made from another (two-factor turned on
 * or off, the desktop app's hand-off) arrives with these already set and keeps them, so it can't
 * claim a stronger or later sign-in than the one it came from. A password change carries on the
 * session that changed it. Anything else is a fresh sign-in through the endpoint making it.
 */
async function signInRecord(
  session: Record<string, unknown> & { userId: string; createdAt: Date },
  context: GenericEndpointContext | null,
): Promise<{ signInMethod: string; signedInAt: Date }> {
  // Made from another session
  if (session.signInMethod !== undefined)
    return {
      signInMethod: signInMethodOf(session.signInMethod),
      signedInAt: (session.signedInAt as Date | null) ?? session.createdAt,
    };

  // A password change carries on the session that made it
  const current = context?.context.session?.session as
    | {
        signInMethod?: string | null;
        signedInAt?: Date | null;
        createdAt: Date;
      }
    | undefined;
  if (context?.path === "/change-password" && current)
    return {
      signInMethod: signInMethodOf(current.signInMethod),
      signedInAt: current.signedInAt ?? current.createdAt,
    };

  // A fresh sign-in, as the endpoint making it says
  const user =
    context?.path === "/sign-in/email"
      ? await context.context.internalAdapter.findUserById(session.userId)
      : null;
  return {
    signInMethod: signInMethodFor(
      context?.path,
      (user as { twoFactorEnabled?: boolean } | null)?.twoFactorEnabled ??
        false,
    ),
    signedInAt: new Date(),
  };
}

/**
 * Refuses an admin adding a passkey or two-factor from a session that signed in with only a
 * password while the account already has one of them: they sign in with it first.
 */
async function assertMayEnrol(
  db: Database,
  person: {
    id: string;
    role?: string | null;
    twoFactorEnabled?: boolean | null;
  },
  session: { signInMethod?: string | null },
): Promise<void> {
  // Only admins, and only sessions that signed in with a password alone
  if (!ADMIN_ROLES.includes(person.role as never)) return;
  if (isStrongSignIn(signInMethodOf(session.signInMethod))) return;

  // An account with neither has nothing stronger to sign in with yet
  const [passkeys] = await db.primary
    .select({ id: schema.passkey.id })
    .from(schema.passkey)
    .where(eq(schema.passkey.userId, person.id))
    .limit(1);
  if (!passkeys && !person.twoFactorEnabled) return;
  throw new APIError("FORBIDDEN", {
    code: "STRONG_SIGN_IN_REQUIRED",
    message:
      "Sign in with your passkey or two-factor code first, then add another.",
  });
}

/** The configured Better Auth instance. */
export type Auth = Awaited<ReturnType<typeof createAuth>>;

// ---------- Transactions ---------- //

/**
 * Runs `fn` in one database transaction that Better Auth's own writes join, so a change made
 * through Better Auth (creating an account, ending sessions) and its audit entry commit together
 * or not at all. Better Auth finds its database through async context; this points it at an
 * adapter bound to the transaction for the length of `fn`. Its after-commit hooks run once the
 * transaction has committed.
 */
export async function inAuthTransaction<T>(
  auth: Auth,
  db: Database,
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  const ctx = await auth.$context;
  const storage = await getCurrentDBAdapterAsyncLocalStorage();
  const pendingHooks: Array<{ run: () => Promise<void>; handled: boolean }> =
    [];

  // Better Auth's writes go through the transaction while `fn` runs
  const result = await db.primary.transaction((tx) =>
    storage.run(
      {
        adapter: drizzleAdapter(tx, { provider: "pg", schema })(ctx.options),
        pendingHooks,
        isTransactionActive: true,
      },
      () => fn(tx),
    ),
  );

  // Then what Better Auth queued for after the commit, as it would: a failure skips the later
  // hooks that don't handle their own errors, and is thrown once the rest have run
  let failure: unknown;
  for (const hook of pendingHooks) {
    if (failure !== undefined && !hook.handled) continue;
    try {
      await hook.run();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
  return result;
}

// ---------- Secrets ---------- //

/** The version number Better Auth gave the current key before versions came from the key itself. */
const OLD_CURRENT_VERSION = 2;

/**
 * Better Auth's secrets: one per master key, each with a version number taken from the key itself,
 * so what Better Auth encrypts (two-factor secrets, backup codes) names the key that opens it across
 * any number of rotations. The current key comes first. Values sealed before versions existed are
 * bare; they open with `legacy`, the key that was current when they were made (the previous key
 * during a rotation).
 */
export async function authSecrets(
  masterKey: Uint8Array<ArrayBuffer>,
  previousMasterKey?: Uint8Array<ArrayBuffer>,
): Promise<{
  versions: Array<{ version: number; value: string }>;
  legacy: string;
  current: number;
}> {
  // One derived secret and version per master key
  const derive = async (key: Uint8Array<ArrayBuffer>) => {
    const raw = await deriveKey(key, "better-auth");
    const digest = new Bun.CryptoHasher("sha256").update(raw).digest("hex");
    return {
      version: 1000 + Number.parseInt(digest.slice(0, 7), 16),
      value: Buffer.from(raw).toString("base64"),
    };
  };
  const current = await derive(masterKey);
  const previous = previousMasterKey
    ? await derive(previousMasterKey)
    : undefined;

  // Values an earlier build labelled with a fixed version were sealed with the key current then;
  // housekeeping moves them onto this key's own version within the hour, so upgrade before rotating
  const versions = [current, ...(previous ? [previous] : [])];
  versions.push({ version: OLD_CURRENT_VERSION, value: current.value });
  return {
    versions,
    legacy: (previous ?? current).value,
    current: current.version,
  };
}

/** Throws a Better Auth error when the server's sign-up policy doesn't let this email sign up. */
async function assertSignupAllowed(
  settings: Settings,
  email: string,
): Promise<void> {
  const refusal = await new SignupPolicy(settings).refusal(email);
  if (refusal) throw new APIError("FORBIDDEN", { message: refusal });
}
