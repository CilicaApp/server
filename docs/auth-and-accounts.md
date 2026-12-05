# Authentication, accounts, plans and settings

This document covers who can sign in and how, the accounts and organisations the server keeps, what each account may use (plans and entitlements), the public capabilities document, runtime settings, rate and concurrency limits, and outgoing email.

Related documents:

- `docs/architecture.md`: how the server is put together, roles, `Services`, the HTTP app.
- `docs/sync-keys-and-sharing.md`: devices, encryption keys, passkey unlock, key relays, sharing.
- `docs/gateways-and-tasks.md`: the AI gateway, cloud transcription, metering, remote tasks.
- `docs/admin-and-management.md`: the dashboard, the management API, admin scopes, the audit log.
- `docs/web-pages.md`: the browser pages (`/signin`, `/desktop-sign-in`, ...) and the web editor at `/app`.
- `docs/making-changes.md` and `docs/testing.md`: general recipes and the test harness.
- In the app repository (`../client`): `docs/proposals/server-plan.md` (§4 capabilities, §5 accounts, §10 plans, §13 administration, §15 limits), `docs/sync/server-api.md` (the client API) and `docs/sync/crypto.md` (encryption).

The one rule that matters most here: **configure Better Auth, don't fork its behaviour.** Sign-in, sessions, passwords, two-factor, passkeys and organisation tables all belong to Better Auth (desktop sign-in by redirect is the one flow the server adds as its own plugin, because Better Auth has none; it still makes sessions through Better Auth). The server adds policy around it (options, hooks, database hooks, disabled paths) and never reimplements or patches what it does. Reading or recovering a person's encryption keys is impossible from anything in this area: those keys only exist on their devices. The one thing that can clear them is the person starting over themselves (`KeyReset`, in [sync-keys-and-sharing.md](sync-keys-and-sharing.md)), which deletes everything encrypted with them.

---

## 1. Authentication

### Purpose

Gives people one account per server that the desktop app, the browser pages, the web editor and the dashboard all share. Better Auth (`better-auth`, plus `@better-auth/passkey`) does the work; `src/auth/auth.ts` configures it.

### Code map

| File                           | What it holds                                                                                                                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/auth/auth.ts`             | `createAuth(deps)`, which builds the Better Auth instance; `DESKTOP_CLIENT_ID` (`"cilica-desktop"`, the client id of redirect sign-in); `asProvisioning(fn)`; the `Auth` type; `assertSignupAllowed`. |
| `src/auth/roles.ts`            | `ADMIN_ROLES` (`owner`, `admin`, `support`, `billing`) and `AdminRole`. Kept apart so browser code can import it.                                                                                     |
| `src/auth/sign-in-method.ts`   | How a session signed in: `SignInMethod` (`password`, `passkey`, `two-factor`), `signInMethodFor(path, twoFactorEnabled)`, `signInMethodOf`, `isStrongSignIn`, `signedInAtOf`.                         |
| `src/auth/desktop-sign-in.ts`  | `desktopSignIn(options)`, the plugin for desktop sign-in by redirect (`/desktop/authorize`, `/desktop/token`); `loopbackRedirect(value)`.                                                             |
| `src/auth/opaque.ts`           | `OpaquePasswords` (OPAQUE registration, login, proofs, Better Auth's password `hash`/`verify`) and `opaquePasswords(passwords)`, the plugin for `/opaque/*`.                                          |
| `src/db/schema/passwords.ts`   | `password_ticket`: sealed OPAQUE login states and one-time proofs, minutes long.                                                                                                                      |
| `src/auth/signup-policy.ts`    | `SignupPolicy`: `refusal(email)` and `allows(email)`, driven by the `signup.policy` setting.                                                                                                          |
| `src/auth/rate-limit-store.ts` | `AuthRateLimitStore`: Better Auth's rate-limit storage backed by the server's `Limiter`, used only when clustered.                                                                                    |
| `src/http/session.ts`          | `requireSession(auth)` Hono middleware, `SessionUser`, `SessionEnv` (`user`, `sessionId` variables).                                                                                                  |
| `src/http/client-ip.ts`        | `ClientAddress` (works out the client address) and `CLIENT_IP_HEADER` (`x-cilica-client-ip`).                                                                                                         |
| `src/http/app.ts`              | Mounts Better Auth at `/api/auth/*` and copies `X-Retry-After` to `Retry-After` on 429s.                                                                                                              |
| `src/db/schema/auth.ts`        | Better Auth's tables, **generated** (see "Regenerating the auth schema").                                                                                                                             |
| `scripts/auth-cli.ts`          | Entry point for the Better Auth CLI that generates `src/db/schema/auth.ts`.                                                                                                                           |

`createAuth` is called once in `Services.create` (`src/services.ts`) with `config`, `db`, `settings`, `outbox`, `templates`, `passkeys` (`PasskeyUnlock`), `passwords` (`OpaquePasswords`), `passwordUnlock` (`PasswordUnlock`) and, when `config.isClustered` (`VALKEY_URL` is set), `rateLimitStore: new AuthRateLimitStore(limiter)`.

### Better Auth configuration (`createAuth`)

Base:

- `baseURL` is `CILICA_PUBLIC_URL`'s origin, `basePath` `/api/auth`, `appName` `Cilica`.
- `trustedOrigins` is the public origin plus the dashboard's origin when `CILICA_ADMIN_PORT` gives it its own (`config.adminOrigin`). Passkeys use the same list as their `origin`, and `rpID` is the public hostname, which is why `CILICA_ADMIN_URL` must be on the same site.
- Its secrets are derived from the master key with `deriveKey(masterKey, "better-auth")` (`authSecrets` in `src/auth/auth.ts`), so operators manage one secret. `secrets` always lists the current key first, then the previous one during a rotation, each with a version number taken from the key itself, so what Better Auth encrypts (two-factor secrets and backup codes, `$ba$<version>$…`) names the key that opens it across any number of rotations. Version 2 is kept as an alias of the current key for values an earlier build labelled that way. `secret` (Better Auth's fallback for bare values from before versions existed) is the previous key during a rotation, else the current one. `Reseal` re-encrypts these values under the current version.
- `inAuthTransaction(auth, db, fn)` runs `fn` in one Drizzle transaction that Better Auth's own writes join (through its async context), so a change made through Better Auth and its audit entry commit together. Better Auth's after-commit hooks run after the commit.
- Database: `drizzleAdapter(db.primary, { provider: "pg", schema })`. IDs are UUIDv7 (`advanced.database.generateId`).
- `telemetry: { enabled: false }`. The server never phones home.
- Cookies: prefix `cilica`, `Secure` when the public URL is https.

Sign-in methods:

| Method                             | Configuration                                                                                                                                                                                                                                                                          | Can be turned off                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Email and password (OPAQUE)        | `emailAndPassword` with its `hash` and `verify` handed to `OpaquePasswords` (see "Passwords" below): the server never sees a password. Email verification required before a password sign-in works, confirming doesn't sign in, reset links last 1 hour, a reset revokes all sessions. | `auth.password` setting (blocks `/sign-in/email` and `/opaque/login` in the before-hook). |
| Passkey                            | `passkey({ rpID, rpName: "Cilica", origin })`.                                                                                                                                                                                                                                         | No. The capabilities document always reports `passkey: true`.                             |
| Two-factor (TOTP and backup codes) | `twoFactor({ issuer: "Cilica" })`.                                                                                                                                                                                                                                                     | No. Admins can reset it for someone (`Accounts.resetTwoFactor`).                          |
| Redirect sign-in (desktop app)     | `desktopSignIn` (`src/auth/desktop-sign-in.ts`, the server's own plugin): codes last 60 seconds, only client id `cilica-desktop`, only a loopback listener.                                                                                                                            | No.                                                                                       |

Other plugins:

- `bearer()`: lets a session token be sent as `Authorization: Bearer …`. This is how the desktop app authenticates.
- `opaquePasswords(passwords)`: the OPAQUE endpoints `/opaque/register`, `/opaque/login` and `/opaque/login/finish` (see "Passwords").
- `organization({ allowUserToCreateOrganization: false, membershipLimit })`: provides the `organization`, `member` and `invitation` tables. People can't create organisations themselves; admins and services do, through `Organizations` (section 2). **Every plugin endpoint that changes an organisation or its members is listed in `disabledPaths`** (create, update, delete, invite, accept, reject and cancel invitations, remove member, change role, leave), so `Organizations` is the only way in and members are only added within seats, with an owner kept and every change audited. The reading endpoints stay. `membershipLimit` reads the seats from `Entitlements.forOrganization` (no seats quota is unlimited), so a server-side Better Auth call that adds a member (`auth.api.addMember`) stops at the plan's seats too.
- `admin({ defaultRole: "user", adminRoles: ADMIN_ROLES, roles })`: provides `user.role`, `user.banned`, `banReason`, `banExpires`, and makes Better Auth refuse sessions for banned (suspended) accounts. The roles in `authRoles` exist only so the plugin accepts them; **every admin plugin endpoint is listed in `disabledPaths`** (impersonation, create, list, set role, ban, remove, update, sessions, has-permission, get) because the dashboard and management API go through the server's own services and scopes (`src/manage/scopes.ts`, see `docs/admin-and-management.md`). Impersonation is never offered.

Sessions (`session`):

- Last 30 days, refreshed when older than a day (`updateAge`).
- `cookieCache` is off, so a suspension, role change or "sign out everywhere" applies on the very next request.
- Dashboard sessions are further limited to 12 hours, plus a fresh sign-in for destructive actions, by `src/manage/router.ts` (`ADMIN_SESSION_MS`), not by Better Auth. See `docs/admin-and-management.md`.
- **Each session records how and when it signed in**: `session.sign_in_method` (`password`, `passkey` or `two-factor`) and `session.signed_in_at` (Better Auth `additionalFields`, `input: false`, so `/update-session` can't set them). What the account has set up says nothing about how a session signed in (a reset password signs in with only that, whatever passkeys the account has), so everything that needs more than a password asks the session: the dashboard (see `docs/admin-and-management.md`) and the enrolment rule below. Everything that needs a recent sign-in reads `signed_in_at` (`requireSession` sets `signedInAt` from it; the dashboard's 12 hours and 5 minutes count from it). Sessions from before migration `0015_session_sign_in` have neither, and count as a password sign-in at their `created_at` (`signInMethodOf`, `signedInAtOf`).

### Hooks

`hooks.before` (`createAuthMiddleware`) runs on every Better Auth request:

1. **Sign-up policy.** On `/sign-up/email`, unless inside `asProvisioning`, `assertSignupAllowed` throws `APIError("FORBIDDEN")` with `SignupPolicy`'s message.
2. **Password sign-in turned off.** `/sign-in/email` and `/opaque/login` when `auth.password` is false, with a message saying to use a passkey.
3. **Passkey removal.** On `/passkey/delete-passkey`, it looks up the session through `instance.api.getSession` (the full pipeline, because the bearer plugin's header rewriting only applies after this hook) and calls `PasskeyUnlock.beforeRemoval(userId, passkeyId)`. If that passkey could unlock the account, the account is marked for a key rotation (`account_key.rotation_pending`). See `docs/sync-keys-and-sharing.md`.

`hooks.after` on `/change-password` (with a session) removes the account's password unlock **with** a rotation (`PasswordUnlock.remove(userId, "changed")`): the old export key no longer matches, and a device that's already unlocked makes a new one at its next password sign-in. The keys move on as after a reset, because proving the old password doesn't make the changer its only holder: a password is usually changed because someone else may know it, and they could have opened the old wrap, as could a server that kept it and guessed the old password offline. With `revokeOtherSessions`, the other sessions end too.

`onPasswordReset` (Better Auth's callback after `/reset-password`) marks the email verified (the link reached the inbox) and removes the password unlock **with** a rotation (`PasswordUnlock.remove(userId, "reset")`, which sets `account_key.rotation_pending`), because whoever knew the old password may not be the person resetting it.

`databaseHooks.session.create.before` records the sign-in on every new session (`signInRecord` in `auth.ts`):

- A session made from another one arrives with `signInMethod` already set and keeps it and its `signedInAt`. Better Auth does this when two-factor is turned on or off (it remakes the session, passing the old one), and the desktop hand-off does it on purpose (below). So turning on two-factor or adding a passkey never makes the session that did it any stronger.
- `/change-password` (which makes a new session when it revokes the others) carries on the changing session's record.
- Anything else is a fresh sign-in at the current time, named by the endpoint (`signInMethodFor`): `/passkey/verify-authentication` is `passkey`; `/two-factor/verify-totp` and `/two-factor/verify-backup-code` are `two-factor`; `/sign-in/email` is `password`, or `two-factor` for an account with two-factor on, since then the session only survives Better Auth's two-factor after-hook when the browser carries a trust cookie from an earlier two-factor sign-in. Anything else (a reset, sign-up) is `password`.

**Adding a passkey or two-factor** (`/passkey/generate-register-options`, `/passkey/verify-registration`, `/two-factor/enable`) is refused for an admin whose session signed in with a password alone while the account already has a passkey or two-factor (403 `STRONG_SIGN_IN_REQUIRED`, "Sign in with your passkey or two-factor code first, then add another."). Otherwise someone holding only the password (a reset, a guess) could enrol their own factor and sign in to the dashboard with it. An admin with neither may add a first one from any session, as the dashboard asks them to; people who aren't admins are unaffected.

**An admin's first passkey or two-factor is emailed about.** `hooks.after` on a successful `/passkey/verify-registration`, and `databaseHooks.user.update.after` on the endpoints that turn two-factor on (`/two-factor/enable`, `/two-factor/verify-totp`, `/two-factor/verify-otp`, which update the account only for that), call `onSignInFactorAdded`. `FactorNotice` (`src/account/factor-notice.ts`) then, for an admin (any role in `ADMIN_ROLES`) and only for their first passkey (two-factor is turned on once), queues `EmailTemplates.signInFactorAdded`: what was added and when, and if it wasn't them, to choose a new password (a link to `/forgot-password`, which signs everyone out) and remove the passkey, or have another admin turn off their two-factor. Nothing else is in it. It also audits `admin.sign_in_factor_added` with the factor, and for a passkey the ids of the account's passkeys then (`covers`). A passkey counts as a first unless one an earlier notice covered is still on the account, decided in a transaction holding a per-account advisory lock (`lockFor`, `factor-notice:<userId>`): two passkeys registered at once still send one email, and once every passkey is gone the next one is a first again. If the email can't be queued the audit entry is rolled back with it, so the next factor tries again. A notice that can't be queued is logged (`sign-in factor notice not queued`), and never fails the enrolment. This covers what the enrolment rule can't: an admin with only a password, whose mailbox someone else controls, can still be reset and given a first factor, and now hears about it.

`databaseHooks.session.delete.after` calls `onSessionEnded` for every session that ends. Every path that ends one goes through Better Auth's internal adapter (no secondary storage is configured, so each deletion runs the hook, after the commit when inside a transaction), and `Services` sends it to the realtime hub, which closes the realtime and transcription sockets opened with that session on every node (see `docs/sync-keys-and-sharing.md`, Realtime, and `docs/gateways-and-tasks.md`, Stream flow). Never delete `session` rows directly; end them through `ctx.internalAdapter`.

`databaseHooks.user.create.before` enforces the sign-up policy again on **every** account creation, whatever the path (defence in depth), and forces `role: "user"` on accounts created outside provisioning, so nobody can sign up with an admin role.

`asProvisioning(fn)` uses an `AsyncLocalStorage` flag to lift the sign-up policy for accounts created inside `fn`. Only `Accounts.provision` uses it (first-run setup, admins adding someone, the management API). Never call it from a public route.

### Passwords (OPAQUE)

Passwords use OPAQUE (RFC 9807), an asymmetric password-authenticated key exchange: the browser or app proves it knows the password without sending it, and the server stores a record it can't test guesses against without running the protocol. The same run gives the client a 64-byte **export key** the server never learns, which unlocks the person's notes on a new device (password unlock, crypto.md §20, `docs/sync-keys-and-sharing.md`). The server uses `@serenity-kit/opaque` 1.1.0 (opaque-ke 4 in WebAssembly: Ristretto255, `TripleDh<Ristretto255, Sha512>`, Argon2id t=3 m=64 MiB p=4 as the key-stretching function, no custom identifiers). The app's Rust implementation must match it byte for byte.

**Better Auth isn't forked.** Its sign-up, sign-in, reset, change-password and two-factor endpoints are used as they are; only what passes through their `password` fields changes:

| Where a password goes                                                                                   | What the client sends instead                                                                         | What `OpaquePasswords` does                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new password (`/sign-up/email`, `/reset-password`, `/change-password` `newPassword`, first-run setup) | `opaque$v1$<registrationId>$<registrationRecord>` from `/opaque/register` and the client's own finish | `hash()` checks the registration id (an HMAC over a fresh identifier and the time, keyed by `deriveKey(masterKey, "opaque-registration")`, 15 minutes) and the 192-byte record, and stores `opaque$v1$<identifier>$<record>` as the `credential` account's password. Anything else, plaintext included, is refused with 400 `PASSWORD_NOT_PROTECTED`. |
| The current password (`/sign-in/email`, two-factor enable and disable, backup codes)                    | `opaque-proof$<token>` from `/opaque/login/finish`                                                    | `verify()` consumes the proof (single use, 2 minutes) and checks it was made for this stored record, in constant time.                                                                                                                                                                                                                                |

The endpoints (rate limits in the table below):

1. `POST /opaque/register` `{ registrationRequest }` → `{ registrationId, registrationResponse }`. Anyone may call it; it stores nothing.
2. `POST /opaque/login` `{ email, startLoginRequest }` → `{ loginId, loginResponse }`. Counts an attempt against `auth.passwordAttempts` per account (limiter key `password:<SHA-256 of the email>`, 15 minutes; 429 `TOO_MANY_PASSWORD_ATTEMPTS`). It counts here, not at the finish, because the response is what a client tests a password against. An unknown email gets a response built from a stand-in identifier, the same shape and timing, so it reveals nothing. The server's login state is sealed (`SecretBox`) in a `password_ticket` row (kind `login`, 5 minutes).
3. `POST /opaque/login/finish` `{ loginId, finishLoginRequest }` → `{ proof }`, or 401 `INVALID_EMAIL_OR_PASSWORD`. The proof is stored as a `password_ticket` (kind `proof`, keyed by its SHA-256, 2 minutes).
4. `POST /sign-in/email` `{ email, password: proof }`: Better Auth's own sign-in, including two-factor. With two-factor on, the `set-auth-token` header Better Auth still sends belongs to a session it already deleted; clients check `twoFactorRedirect` first.

The OPAQUE server setup (its long-term key pair) is made on first start and kept sealed in `server_setting` under `opaque.serverSetup` (context `setting:opaque.serverSetup`), so `Reseal` covers it with the other sealed settings. Losing it makes every password unusable. `housekeeping.passwordTickets` (hourly at :23) deletes expired tickets.

**Password rules can only be checked by clients.** The server never sees passwords, so `auth.passwordMinLength`, `auth.passwordCharacterTypes` and `auth.passwordBlockCommon` are published as `signIn.passwordRules` in the capabilities document and checked where people choose a password (`src/web/client/password-rules.ts` for the browser pages and dashboard; the app does the same). A modified client could skip them; that only weakens its own person's password, and every guess still has to go through `/opaque/login` and its attempt limit. Better Auth's own length check is opened up (1 to 2048) because it measures the OPAQUE value, not the password.

Passwords made before OPAQUE (Argon2id hashes from `Bun.password`) no longer verify; those people reset their password by email.

### Sign-up policy (`SignupPolicy`)

| `signup.policy`    | Who can create an account                                                            | Refusal message                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `open`             | Anyone.                                                                              | none                                                                                                             |
| `domains`          | Emails whose domain (lower-cased, after the last `@`) is in `signup.allowedDomains`. | "This server only lets people with certain email addresses sign up. Ask its admin to create an account for you." |
| `invite` (default) | Only people an admin or service provisions.                                          | "This server is invite only. Ask its admin to create an account for you."                                        |
| `closed`           | Nobody through sign-up. Provisioning still works.                                    | "This server isn't taking new accounts."                                                                         |

Sharing also asks `SignupPolicy.allows` before offering someone without an account an invite to sign up (`src/sharing/sharing.ts`), so a share never gets round the policy. The messages are deliberately the same whether or not an account exists, so they reveal nothing about who is registered.

### How each client signs in

**Desktop app: redirect to its loopback address, then a bearer token.** This is OAuth's authorization code with PKCE (RFC 7636) for native apps (RFC 8252). It's the only way the app signs in.

1. The app makes a PKCE verifier and its S256 challenge, plus a random `state`, and listens on `http://127.0.0.1:<port>/callback` (any free port).
2. The app opens `<public>/desktop-sign-in?client_id=cilica-desktop&redirect_uri=…&code_challenge=…&code_challenge_method=S256&state=…&device_name=…` (see `docs/web-pages.md`).
3. In the browser, the person signs in (cookie session) and chooses Allow or Cancel. The page posts `POST /api/auth/desktop/authorize` with the link's fields and `answer: "allow" | "deny"`, and sends the browser to the `redirect` it gets back: the listener with `code` and `state`, or with `error=access_denied` and `state`.
4. The app checks `state` and posts `POST /api/auth/desktop/token` with `client_id`, `code`, `code_verifier` and `redirect_uri`. It gets `{ access_token, token_type: "Bearer", expires_in }`
5. The app holds the browser's request until it has the session, then sends the browser back to `<public>/desktop-sign-in?result=signed-in` (or `failed`, `cancelled`, `ended`), so the last screen is the server's own page.
6. From then on the app sends `Authorization: Bearer <access_token>`.

What `desktopSignIn` checks:

- **`/desktop/authorize`** needs a session. It accepts only client id `cilica-desktop`, method `S256`, a 43-character challenge and a URL-safe `state` of 16 to 128 characters. The redirect must be exactly `http://127.0.0.1:<port>/callback` or `http://[::1]:<port>/callback` (`loopbackRedirect`). `localhost`, other paths, a query, a fragment and credentials are all refused, so the server never redirects anywhere else. Refusals are `{ code: "DESKTOP_…", message }`, written for people.
- **The code.** 32 random bytes, stored in Better Auth's `verification` table under `desktop-sign-in:<SHA-256 of the code>`, with the user id, challenge and redirect. It lasts 60 seconds.
- **`/desktop/token`** consumes the code first (`consumeVerificationValue`, race-safe), so a wrong verifier burns it. It then checks the redirect matches and that S256(verifier) equals the challenge (constant time), and refuses a suspended account. It makes the session with `internalAdapter.createSession`, **carrying over the browser session's sign-in**, stored with the code at `/desktop/authorize`: its `sign_in_method`, its `signed_in_at` (also written as `created_at`, which Better Auth's own freshness checks read), and an `expires_at` no later than the browser session's. So an old or password-only browser session can't hand the app a fresher or stronger one. After that, the app's session is refreshed on use like any other (30 days from use, at most daily); answering `/desktop/authorize` refreshes the browser's session the same way, so the end it carries over is usually its full 30 days. The response is `Cache-Control: no-store`. Errors are OAuth's `{ error, error_description }` (`invalid_client`, `invalid_request`, `invalid_grant`, `access_denied`).

Why no code comparison is needed: a link someone else made sends its code to the listener on the computer it's opened on, where no app is waiting for it, and the code can't be swapped without the verifier, which stays in the app that started the sign-in. Better Auth has no built-in flow for this. `one-time-token` hands over the browser's own session, and `oauth-provider` issues OAuth tokens rather than sessions, so the server adds this plugin and leaves session handling to Better Auth.

**Device authorization is gone.** The app used to sign in with Better Auth's device-code flow and a `/device` approval page. Both were removed, with Better Auth's `device_code` table (`drizzle/0014_drop_device_code.sql`), because a code someone else started could be approved by phishing: the redirect flow above can't be. `/api/auth/device/*` answers 404, and `/device` is no longer one of the pages.

**Browser: cookies.** The account pages, the web editor and the dashboard sign in through `/api/auth/sign-in/*` and hold a `cilica`-prefixed session cookie. A browser using the web editor is also registered as a device with platform `web`; that, and refusing it when the web editor is off, is covered in `docs/sync-keys-and-sharing.md` and `docs/web-pages.md`.

**On the server: `requireSession(auth)`.** Every route that needs a person calls `auth.api.getSession({ headers })`, which accepts either the bearer token or the cookie and refuses suspended accounts. It sets `c.get("user")` and `c.get("sessionId")`, or throws `HttpError.unauthorized()`. Don't read tokens or cookies yourself.

### Client addresses in limits

Better Auth's rate limits and the `session.ip_address` column must use the same client address as every other limit. `src/http/app.ts` resolves it with `ClientAddress.of(c)` and sets it in `x-cilica-client-ip` (removing any value the client sent) before calling `auth.handler`, and `advanced.ipAddress.ipAddressHeaders` is `[CLIENT_IP_HEADER]`, so Better Auth reads only that header.

`ClientAddress.resolve` (configured by `CILICA_TRUSTED_PROXIES` and `CILICA_CLIENT_IP_HEADER`):

1. With `CILICA_CLIENT_IP_HEADER`, that header's first value, if it is an IP address.
2. With `CILICA_TRUSTED_PROXIES` = N (`true` is 1), the entry N places from the end of `X-Forwarded-For`, so a client can't choose its own address.
3. Otherwise, or if the header is missing or malformed, the socket's address.

### Better Auth's rate limits

Enabled everywhere except `NODE_ENV=test`. Counted in memory on a single node; with `VALKEY_URL`, counted in the shared `Limiter` through `AuthRateLimitStore` (keys prefixed `auth:`), so a limit counts once across all nodes. Paths are relative to `/api/auth`.

| Path                                          | Limit per 60 s window                                                            |
| --------------------------------------------- | -------------------------------------------------------------------------------- |
| everything else (default)                     | 100                                                                              |
| `/sign-in/*`                                  | 10                                                                               |
| `/sign-up/*`                                  | 5                                                                                |
| `/forget-password`, `/request-password-reset` | 3                                                                                |
| `/opaque/register`                            | 10                                                                               |
| `/opaque/login`, `/opaque/login/finish`       | 20 each (plus the per-account `auth.passwordAttempts`, counted in the `Limiter`) |
| `/two-factor/*`                               | 10                                                                               |
| `/desktop/authorize`                          | 30                                                                               |
| `/desktop/token`                              | 10                                                                               |

A refused request is a 429; `src/http/app.ts` copies Better Auth's `X-Retry-After` into the standard `Retry-After`.

### Data

Better Auth's tables in `src/db/schema/auth.ts`: `user` (with `role`, `banned`, `ban_reason`, `ban_expires`, `two_factor_enabled`), `session` (token, `ip_address`, `user_agent`, `expires_at`, and the server's `sign_in_method` and `signed_in_at`, added by `0015_session_sign_in`; null on older sessions), `account` (one row per sign-in method; `provider_id = 'credential'` holds the OPAQUE record), `verification`, `passkey`, `two_factor` (secret and backup codes), `organization`, `member`, `invitation`. Every user-owned row cascades on `user` delete.

### Regenerating the auth schema

`src/db/schema/auth.ts` is generated from the plugins in `createAuth`. After adding, removing or reconfiguring a plugin:

1. `bun run db:auth-schema` (runs `auth generate --config scripts/auth-cli.ts --output src/db/schema/auth.ts`). `scripts/auth-cli.ts` builds the auth instance with placeholder configuration (a zero master key, an unused database URL); nothing connects or sends email.
2. Generate the migration as `docs/making-changes.md` describes, and check it is safe to run online.
3. Never hand-edit `src/db/schema/auth.ts`; it is overwritten. If `createAuth` gains a dependency, give it a placeholder in `scripts/auth-cli.ts` too.

---

## 2. Accounts and organisations

### Code map

| File                           | What it holds                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/account/accounts.ts`      | `Accounts`: provision, suspend, restore, sign out everywhere, list, detail, devices, sessions, reset two-factor, resend verification, update. |
| `src/account/organizations.ts` | `Organizations`: list, create, detail, add and remove members (within seats), remove. `OrganizationRole` is `owner`, `admin` or `member`.     |
| `src/account/factor-notice.ts` | `FactorNotice`: emails and audits an admin's first passkey or two-factor (see "Hooks").                                                       |
| `src/account/purge.ts`         | `AccountPurge`: schedules and performs account deletion as a job (`account.purge`).                                                           |
| `src/account/routes.ts`        | `accountRoutes`: `GET /api/v1/me`.                                                                                                            |
| `src/account/setup.ts`         | `Setup`: first-run owner setup code and `GET`/`POST /api/setup`.                                                                              |

These services are used by the dashboard and the management API (`src/manage/operations/accounts.ts`, `organizations.ts`, `system.ts`), which add scopes, the destructive-action rule and webhooks. Routes there are under `/api/manage/v1/accounts…` and `/organizations…`; see `docs/admin-and-management.md`.

### Accounts (`Accounts`)

- **`provision(input, actor)`**: lower-cases the email, refuses an existing one with 409 `email_taken`, creates the user inside `asProvisioning` through Better Auth's `internalAdapter` with the given role (default `user`). With `password` (first-run setup only, an OPAQUE registration value) it links a `credential` account and marks the email verified; otherwise, unless `sendInvite: false`, it emails an invite (`Accounts.sendInvite`): a `reset-password:<token>` verification lasting 7 days and `EmailTemplates.welcome` with `<public>/reset-password?token=…&welcome=1`, where the person chooses a password and then signs in. Choosing it marks the email verified. Audited as `account.create`. No encryption keys exist until the person's first device creates them.
- **`suspend(userId, reason, actor)`**: sets `banned` and `banReason` in a transaction with the audit entry (`account.suspend`), then deletes every session through `internalAdapter.deleteUserSessions`. Data stays.
- **`restore`**: clears the ban (`account.restore`).
- **`signOutEverywhere`**: ends every session (`account.sign_out_everywhere`).
- **`resetTwoFactor`**: sets `two_factor_enabled = false` and deletes `two_factor` rows (`account.reset_two_factor`). Passkeys and password stay.
- **`resendVerification`**: 409 `already_verified` if confirmed, otherwise resends through Better Auth (`account.resend_verification`).
- **`update(userId, { name?, role? }, actor)`**: audited with before and after (`account.update`); a role change ends the person's sessions. The management API's role-change operation (`src/manage/operations/system.ts`) refuses to demote the server's only owner (409 `last_owner`).
- **Reading**: `list` (search by email, name or id, filter by role or suspended, newest first, cursor `before`, limit up to 200), `detail` (counts of devices, sessions, passkeys, passkey unlocks, whether a password exists, organisations), `devices` (names, platforms, dates; never keys), `sessions` (dates, IP, user agent; never tokens, at most 100).

### Organisations (`Organizations`)

Built on Better Auth's `organization` and `member` tables, managed only by admins and services.

- `create({ name, slug, ownerId })`: checks the owner exists, refuses a taken slug (409 `slug_taken`), adds the owner as `owner` member, audits `organization.create`, all in one transaction.
- `addMember(id, { userId, role })`: locks the organisation row (`FOR UPDATE`) so two adds can't both take the last seat, refuses when members ≥ `quotas.seats` from `Entitlements.forOrganization` (409 `no_seats`; no seats quota means unlimited), refuses duplicates (409 `already_member`). It is the only way a member is added: Better Auth's own invitation and membership endpoints are disabled (section 1).
- `removeMember`: refuses to remove the only owner (409 `last_owner`).
- `remove`: in one transaction, deletes the organisation (members cascade), its `entitlement` rows (`subject_type = 'organization'`, which reference it by id only) and audits `organization.delete`. The management operation then clears each former member's `WebEditorAccess` cache and tells their devices; `addMember` and `removeMember` do the same for the person.
- `remove(id)`: deletes the organisation (members cascade), audits `organization.delete`, and returns the former members so the caller can tell their devices that entitlements changed. Members keep their accounts and their own plans.

### Account deletion (`AccountPurge`)

1. `schedule(userId, actor)`: in one transaction, refuses (409 `last_owner`) to delete the server's only owner (owners already being deleted don't count; the owner rows are locked `FOR UPDATE` so two deletions can't each remove the other) or the only owner of an organisation, then marks the account banned with reason `Deleting` and audits `account.delete`. After that it deletes its sessions and enqueues `account.purge` with `{ userId }` (dedupe key the user id, up to 10 attempts).
2. The worker (registered on nodes with the `worker` role in `src/main.ts`, concurrency 2, lease 10 minutes) runs `purge`, then emits the `account.deleted` webhook.
3. `purge(userId)` is safe to re-run. It erases every `space` the person owns (personal and shared) with `SpaceEraser` (`src/sync/erase.ts`): each `sync_blob` object and `sync_doc.snapshot_blob` from blob storage, then rows from the partitioned `sync_doc_update` and `sync_record` tables (they have no foreign keys), then the spaces. Then, in one transaction, `Sharing.leaveAll` takes the person out of shared spaces other people own and marks each `rotation_needed` (their devices may still hold its key), it deletes `entitlement` rows with `subject_type = 'user'` for the person (they reference the account by id only), and it deletes the `user` row, and everything else cascades: sessions, sign-in accounts, passkeys, two-factor, organisation memberships, `account_key`, `recovery_wrap`, `key_start_over`, `passkey_unlock`, `key_relay`, `device`, spaces with their members, grants, invites and links, `usage_event`, `usage_threshold`, remote tasks and runs. Rows other people own that name the person (`acceptedBy`, `createdBy`) are set to null.

After the commit, each owner of a space they left hears a new key is owed (`Sharing.afterLeavingAll`). Members of a shared space the person owned keep whatever their devices already hold; nothing on anyone's devices is touched. Their sockets closed at `schedule`, when their sessions ended.

### `GET /api/v1/me`

`accountRoutes` (`requireSession`) returns `{ account: { id, email, name, emailVerified }, entitlements: Entitlements.forUser(id), usage: { ...Metering.summary(id), storageBytes } }`. The app reads it after signing in and again whenever it is told entitlements changed, to build its Account page and decide which server-backed options to show.

### First-run setup (`Setup`)

A fresh server has no account with role `owner`.

- On start, each node with the `api` role calls `Setup.issueCode()`. If setup is needed and no live code exists, it makes one (20 random bytes, grouped as `xxxxxx-xxxxxx-…`), stores only its SHA-256 hash with a 24-hour expiry in `server_setting` under the key `setup.code`, and logs a warning with `setupUrl` (`/admin/setup?code=…` on the dashboard origin). Only the node that made the code prints it.
- `cilica-server setup-code` calls `issueCode(true)` to replace it and prints it (or says the server already has an owner).
- `GET /api/setup` returns `{ needed }`. `POST /api/setup` takes `{ code, email, name, password }` (password at least 12 characters). `Setup.complete` checks the hash in constant time (`safeEqual`), deletes the row first so two racing attempts can't both succeed, then calls `Accounts.provision` with role `owner` as the `SYSTEM` actor. If provisioning fails, the code is put back so the person can fix the problem and retry.
- Once an owner exists, setup refuses with 409 `already_set_up`.
- While setup is needed, the server's root (`GET /`) redirects to `/admin/setup` instead of sign-in, the web editor or `/get-the-app`, so someone opening a fresh server in a browser lands on setup without the logged link (they still need the code). `HttpApp` wires `Setup.needed()` into `WebPages`, which stops checking once it sees an owner.

### Security and privacy invariants

- Nothing in `src/account/` reads or resets encryption keys, and no response includes session tokens, passkey material, two-factor secrets or password hashes.
- Every action is audited (`AuditLog.record`).
- The setup code is stored only as a hash.
- Suspension must end sessions through Better Auth (`internalAdapter.deleteUserSessions`), not by deleting rows by hand.

---

## 3. Plans and entitlements

### Purpose

Plans are data, not code: named bundles of feature switches and quotas, defined in the dashboard or through the management API. An entitlement gives a person or an organisation a plan, optionally with overrides, an end date and a grace period. A billing service (outside this server) keeps `valid_until` current through the management API.

### Code map

| File                            | What it holds                                                                                                                                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/db/schema/plans.ts`        | `plan` and `entitlement` tables; `PlanFeatures` and `PlanQuotas` types.                                                                                                                             |
| `src/plans/entitlements.ts`     | `Entitlements`: `forUser`, `forOrganization`, `defaultPlan`; the merge rules.                                                                                                                       |
| `src/plans/plan-admin.ts`       | `PlanAdmin`: create, update, set default, archive plans; grant and revoke entitlements; zod schemas `featuresSchema`, `quotasSchema`, `planInputSchema`, `entitlementInputSchema`; change listener. |
| `drizzle/0003_default_plan.sql` | Seeds the `standard` default plan and the unique index allowing only one default.                                                                                                                   |

### Data

`plan`: `id` (text, `^[a-z0-9][a-z0-9-]{1,40}$`), `name`, `description`, `features` (jsonb), `quotas` (jsonb), `addon`, `is_default`, `archived_at`. A partial unique index (`plan_single_default`) allows at most one default.

`entitlement`: `id` (UUIDv7), `subject_type` (`user` or `organization`), `subject_id`, `plan_id`, `overrides` (`{ features?, quotas? }`), `valid_until` (null means no end), `grace_days` (default 14, 0 to 90), `source` (`<actorType>:<actorId>`), `external_ref` (opaque, for example a billing subscription id). Unique on `(subject_type, subject_id, plan_id)`, so granting the same plan again updates the existing grant.

### Features and quotas

| Feature         | Meaning                                                                                          | Checked in                                                   |
| --------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `sync`          | The space owner can write to sync. Without it, changes stay on devices (402 `sync_unavailable`). | `Sync.assertCanWrite` (`src/sync/sync.ts`)                   |
| `backup`        | Backup.                                                                                          | Not checked by any server code today (see notes at the end). |
| `webEditor`     | Use Cilica in the browser at `/app`.                                                             | `WebEditorAccess.forUser` (`src/web-editor/access.ts`)       |
| `sharing`       | Share notes with other accounts.                                                                 | `Sharing` (`src/sharing/sharing.ts`)                         |
| `linkSharing`   | Share by link. Falls back to `sharing` when the plan doesn't set it.                             | `Sharing`                                                    |
| `collaboration` | Presence and cursors in shared notes. Falls back to `sharing`.                                   | `Sharing.collaborationAllowed`                               |
| `transcription` | Cloud transcription.                                                                             | `Metering.admit` (`src/usage/metering.ts`)                   |
| `ai`            | The AI gateway.                                                                                  | `Metering.admit`                                             |
| `remoteTasks`   | Scheduled tasks run on the server.                                                               | `RemoteTasks`, `TaskRunnerWorker` (`src/tasks/`)             |

| Quota                          | Meaning                                                                                    | A missing quota means |
| ------------------------------ | ------------------------------------------------------------------------------------------ | --------------------- |
| `storageBytes`                 | Blob storage per owner; new files are refused with 507 `storage_full`, text keeps syncing. | unlimited             |
| `transcriptionSecondsPerMonth` | Monthly cloud transcription allowance.                                                     | unlimited             |
| `aiCreditsPerMonth`            | Monthly AI credits.                                                                        | unlimited             |
| `seats`                        | Members an organisation may have.                                                          | unlimited             |
| `remoteTasks`                  | Number of server-run tasks.                                                                | unlimited             |

Gateways and metering are described in `docs/gateways-and-tasks.md`; sharing in `docs/sync-keys-and-sharing.md`.

### Default plan

Migration `0003_default_plan.sql` inserts `standard` ("Everything this server offers, with no limits."): `sync`, `backup`, `webEditor`, `sharing`, `transcription`, `ai`, `remoteTasks` all true, no quotas, `is_default = true`. Migration `0008_sharing.sql` adds `linkSharing` and `collaboration` to every plan that had `sharing`. Cilica Cloud edits plans in the dashboard. `Entitlements.defaultPlan()` throws if there is no non-archived default; `PlanAdmin.archive` refuses to archive the default, and `setDefault` refuses add-ons.

### How effective entitlements are worked out (`Entitlements.resolve`)

1. Collect the subject's entitlements on non-archived plans. For a user, that is their own plus those of every organisation they are a member of; for an organisation, only its own.
2. Work out each entitlement's state: `active` until `valid_until` (or forever with none), then `grace` for `grace_days`, then `lapsed`. Lapsed ones are dropped.
3. The base plan is the live non-add-on entitlement ending last; if none, the default plan.
4. Merge: the base plan's features and quotas, then the base entitlement's overrides; then for each add-on, its true features only (an add-on never turns a feature off), its quotas added to the base (a quota unlimited in the base stays unlimited), then that add-on entitlement's overrides.
5. Return `{ plan, addons, features, quotas, state, validUntil }`. `state` is `lapsed` when the subject had a base grant but none is live, so the app can explain what changed. Data is never deleted because a plan lapsed.

### How a request checks an entitlement

There is no middleware. The service that owns the feature calls `entitlements.forUser(userId)` and reads `features.<name>` or `quotas.<name>`, then throws an `HttpError` written for people:

- Not included: 402 with code `not_included` (gateways, sharing) or a feature-specific code (`sync_unavailable`).
- Over a monthly quota: 402 `quota_exceeded` (`Metering.admit`).
- Over storage: 507 `storage_full`.

For shared spaces, the check is against the **space owner's** plan (`access.ownerId`), not the caller's. `Entitlements.forUser` reads the database every time (through `db.reader`); `WebEditorAccess` caches its answer for 30 seconds and is cleared by `forget(userId)` on a change.

### Changing plans and grants (`PlanAdmin`)

`create`, `update`, `setDefault`, `archive`, `grant` (upsert on subject and plan; sets `source` from the actor), `revoke`. Each is audited (`plan.create`, `plan.update`, `plan.set_default`, `plan.archive`, `entitlement.grant`, `entitlement.revoke`). After `update`, `archive`, `grant` and `revoke`, the listener set with `onChange` is called with the affected user ids (a user, or every member of an organisation). `Services.create` wires it to `webEditor.forget`, `realtime.entitlementsChanged` (devices re-read `/api/v1/me` within seconds) and the `entitlement.changed` webhook.

---

## 4. Capabilities document

### Purpose

`GET /.well-known/cilica` (public, `Cache-Control: public, max-age=60`) tells a client, before anyone signs in, what this server is and offers. The app builds its sign-in and feature UI from it. Nothing in it is secret.

### Code map

`src/capabilities/capabilities.ts`: `Capabilities` (`register(feature, probe)`, `document()`), `CapabilitiesDocument`, `FeatureName`, `PROTOCOL_VERSION` (1), `MIN_PROTOCOL_VERSION` (1), `SERVER_VERSION` (from `package.json`), `MAX_UPLOAD_BYTES` (512 MiB). Probes are registered in `src/services.ts`.

### Fields

| Field                   | Source                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `name`                  | `server.name` setting.                                                                                                       |
| `version`               | `SERVER_VERSION`.                                                                                                            |
| `protocol`              | `{ current: 1, minimum: 1 }`. Clients refuse servers outside their supported range.                                          |
| `signIn.password`       | `auth.password` setting.                                                                                                     |
| `signIn.passwordRules`  | `{ minLength, characterTypes, blockCommon }` from the `auth.password*` settings, for clients to check new passwords against. |
| `signIn.passkey`        | Always `true`.                                                                                                               |
| `signIn.social`         | Always `[]`.                                                                                                                 |
| `signUp`                | `signup.policy` setting.                                                                                                     |
| `features`              | One entry per registered probe that returns a descriptor (see below). Absent means unavailable.                              |
| `links`                 | `links.upgrade`, `links.billing`, `links.privacy`, `links.support` settings, omitting empty ones.                            |
| `limits.maxUploadBytes` | `MAX_UPLOAD_BYTES`.                                                                                                          |

### Feature flags and what turns them on

A feature appears when its probe returns a descriptor (`{}` or `{ details }`). These are server-level: they say the server offers it, not that a given person's plan includes it (that is `/api/v1/me`).

| Feature                                   | Probe                                       | Listed when                                                                                                                                            |
| ----------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `webEditor`                               | `WebEditorAccess.serverState() === "ready"` | `webEditor.enabled` is on and a web editor build is installed.                                                                                         |
| `passkeyUnlock`                           | `WebEditorFiles.available()`                | A web build is installed, even with the web editor off. Server-only, not a plan feature.                                                               |
| `sharing`, `linkSharing`, `collaboration` | `Sharing.feature(name)`                     | `sharing.enabled` is on, plus `sharing.links` for `linkSharing` and `sharing.collaboration` for `collaboration` (see `docs/sync-keys-and-sharing.md`). |
| `ai`                                      | `AiProviders.feature()`                     | An AI provider is set up (see `docs/gateways-and-tasks.md`).                                                                                           |
| `transcription`                           | `TranscriptionProviders.feature()`          | A transcription provider is set up.                                                                                                                    |
| `remoteTasks`                             | `RemoteTasks.feature()`                     | `remoteTasks.enabled`, a task runner binary and an AI provider.                                                                                        |

`sync` and `backup` are in `FeatureName` but no probe is registered for them, so they never appear in the document today.

Probes run on every request for the document, so keep them cheap (settings reads are cached; see below).

---

## 5. Settings

### Purpose

Runtime configuration the dashboard and management API can change without a restart. Anything needed before the database is reachable (database URL, master key, public URL, ports, roles, proxies, Valkey) is in `Config` (`src/config.ts`) instead; see `docs/architecture.md`.

### Code map

| File                       | What it holds                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `src/settings/catalog.ts`  | `SETTINGS`: every setting's zod schema, default, `secret` flag, `env` override and description. `SettingKey`, `SettingValue<K>`. |
| `src/settings/settings.ts` | `Settings`: `get`, `set`, `list`; `SettingView`; `SettingError`.                                                                 |
| `src/db/schema/system.ts`  | `server_setting`: `key`, `value` (jsonb, plain settings), `sealed` (text, secrets), `updated_by`, `updated_at`.                  |

### Every setting

| Key                           | Type                                     | Default  | Env override                              | Secret |
| ----------------------------- | ---------------------------------------- | -------- | ----------------------------------------- | ------ |
| `server.name`                 | string, 1 to 60                          | `Cilica` | `CILICA_SERVER_NAME`                      | no     |
| `signup.policy`               | `open` / `invite` / `domains` / `closed` | `invite` | `CILICA_SIGNUP_POLICY`                    | no     |
| `signup.allowedDomains`       | list of domains (max 200)                | `[]`     | `CILICA_SIGNUP_DOMAINS` (comma-separated) | no     |
| `auth.password`               | boolean                                  | `true`   | none                                      | no     |
| `auth.passwordMinLength`      | integer, 8 to 128                        | `12`     | `CILICA_PASSWORD_MIN_LENGTH`              | no     |
| `auth.passwordCharacterTypes` | integer, 1 to 4                          | `1`      | `CILICA_PASSWORD_CHARACTER_TYPES`         | no     |
| `auth.passwordBlockCommon`    | boolean                                  | `true`   | `CILICA_PASSWORD_BLOCK_COMMON`            | no     |
| `auth.passwordAttempts`       | integer, 3 to 100 (per 15 minutes)       | `10`     | `CILICA_PASSWORD_ATTEMPTS`                | no     |
| `email.transport`             | `log` / `smtp` / `resend` / `postmark`   | `log`    | `CILICA_EMAIL_TRANSPORT`                  | no     |
| `email.from`                  | string, up to 200                        | `""`     | `CILICA_EMAIL_FROM`                       | no     |
| `email.smtpUrl`               | `smtp://` or `smtps://` URL              | `""`     | `SMTP_URL`                                | yes    |
| `email.apiKey`                | string                                   | `""`     | `CILICA_EMAIL_API_KEY`                    | yes    |
| `webEditor.enabled`           | boolean                                  | `false`  | `CILICA_WEB_EDITOR`                       | no     |
| `webEditor.autoUpdate`        | boolean                                  | `true`   | `CILICA_WEB_EDITOR_AUTO_UPDATE`           | no     |
| `sharing.enabled`             | boolean                                  | `true`   | `CILICA_SHARING`                          | no     |
| `sharing.links`               | boolean                                  | `true`   | `CILICA_SHARING_LINKS`                    | no     |
| `sharing.collaboration`       | boolean                                  | `true`   | `CILICA_COLLABORATION`                    | no     |
| `sharing.inviteDays`          | integer, 1 to 90                         | `14`     | `CILICA_INVITE_DAYS`                      | no     |
| `links.upgrade`               | http(s) URL or `""`                      | `""`     | `CILICA_LINK_UPGRADE`                     | no     |
| `links.billing`               | http(s) URL or `""`                      | `""`     | `CILICA_LINK_BILLING`                     | no     |
| `links.privacy`               | http(s) URL or `""`                      | `""`     | `CILICA_LINK_PRIVACY`                     | no     |
| `links.support`               | http(s) URL or `""`                      | `""`     | `CILICA_LINK_SUPPORT`                     | no     |
| `remoteTasks.enabled`         | boolean                                  | `true`   | `CILICA_REMOTE_TASKS`                     | no     |
| `remoteTasks.concurrency`     | integer, 1 to 64                         | `2`      | `CILICA_REMOTE_TASKS_CONCURRENCY`         | no     |
| `remoteTasks.maxRunMinutes`   | integer, 1 to 60                         | `10`     | none                                      | no     |

Provider API keys (AI, transcription) are not settings; they live sealed in their own tables (see `docs/gateways-and-tasks.md`).

### Reading (`Settings.get`)

1. **Environment first.** If the setting's `env` variable is set, its value wins. Strings are taken as is, list settings split on commas, everything else is parsed as JSON (so booleans are `true`/`false`, numbers are digits), then validated with the schema. An invalid value throws `SettingError` on read.
2. **Then the cache.** Each node caches a value for 5 seconds (`CACHE_MS`), so a change on one node reaches others within 5 seconds with no message bus.
3. **Then the database, then the default.** Secrets are opened with `SecretBox.open(sealed, "setting:<key>")`. A stored value that no longer passes its schema falls back to the default.

### Changing (`Settings.set`)

1. Refuses settings whose env variable is set: "This setting is fixed by the … environment variable. Change it there."
2. Validates with the schema; refuses with `SettingError` naming the issue.
3. Secrets are sealed with `SecretBox.seal(JSON, "setting:<key>")` into `sealed` (with `value` null); plain values go in `value`.
4. Upserts the row and records `setting.update` in the audit log **in the same transaction**. `before` is the old value for plain settings and absent for secrets; `after` is `{ value }`, or `{ secret: "replaced" }` for secrets.
5. Clears this node's cache entry.

`Settings.list()` returns a `SettingView` per catalog key, with secrets reduced to `true`/`false` (set or not) and `lockedBy` naming the env variable when one fixes it. The management API exposes `GET /settings` and `PUT /settings/:key` (`src/manage/operations/system.ts`, scopes `settings:read`/`settings:write`), turning `SettingError` into a 400 `invalid_setting`.

Secret settings are re-sealed after a master key rotation by `Reseal` (see "Rotating the master key" in [architecture.md](architecture.md#server-side-crypto-srccrypto)).

### Invariants

- A secret's value never leaves the server: not in `list`, the audit log, logs or API responses. It can only be replaced.
- The sealing context is bound to the key (`setting:<key>`), so a sealed value can't be moved to another setting.
- `server_setting` also holds `setup.code` (the setup code's hash), which is not in the catalog. Don't add a catalog setting with that key.

---

## 6. Limits

### Code map

| File                            | What it holds                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `src/limits/limiter.ts`         | `Limiter` interface (`hit`, `acquire`, `close`), `LocalLimiter`, `ValkeyLimiter`, `RateResult`, `Lease`. |
| `src/limits/circuit-breaker.ts` | `CircuitBreaker` (`openFor`, `succeeded`, `failed`).                                                     |

### Single node vs Valkey

`Services.create` uses `ValkeyLimiter(VALKEY_URL)` when `VALKEY_URL` is set, otherwise `LocalLimiter`. Both pass the same tests (`test/limits.test.ts` runs against Valkey when `TEST_VALKEY_URL` is set).

- **`hit(key, limit, windowMs)`**: fixed-window counter. Local: a map of `{ count, resetAt }`. Valkey: an `EVAL` script doing `INCR`, `PEXPIRE` on the first hit, and `PTTL`; keys are prefixed `cilica:limit:`. Returns `{ allowed, retryAfterMs }`.
- **`acquire(key, max)`**: a concurrency slot, or `null` when all are taken. Local: a counter. Valkey: a sorted set of lease ids scored by expiry; leases live 120 s and are renewed every 40 s while held, so a dead node's slots come back. `release()` is idempotent.

Callers turn a refused `hit` into `HttpError.tooManyRequests(retryAfterSeconds)` (429 with `Retry-After`) and a refused `acquire` into a 429 `too_many_active` or 503.

### Named limits

| Key                                   | Limit                                                                                   | Where                          |
| ------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------ |
| `auth:<Better Auth key>`              | See the Better Auth table in section 1. Only in the shared limiter when clustered.      | `src/auth/rate-limit-store.ts` |
| `password:<SHA-256 of the email>`     | `auth.passwordAttempts` OPAQUE logins per 15 minutes (429 `TOO_MANY_PASSWORD_ATTEMPTS`) | `src/auth/opaque.ts`           |
| `ai:rate:<userId>`                    | 60 requests per minute                                                                  | `src/ai/gateway.ts`            |
| `ai:active:<userId>`                  | 4 replies in progress                                                                   | `src/ai/gateway.ts`            |
| `transcription:rate:<userId>`         | 120 stream tickets or files per minute                                                  | `src/transcription/relay.ts`   |
| `transcription:active:<userId>`       | 2 streams or uploads at once                                                            | `src/transcription/relay.ts`   |
| `transcription:provider:<providerId>` | the provider's `maxConcurrent`, when set (503 `server_busy`)                            | `src/transcription/relay.ts`   |
| `share:create:<userId>`               | 60 shares per hour                                                                      | `src/sharing/sharing.ts`       |
| `share:people:<ownerId>`              | 30 per hour                                                                             | `src/sharing/sharing.ts`       |
| `share:people-day:<ownerId>`          | 200 per day                                                                             | `src/sharing/sharing.ts`       |
| `share:search:<userId>`               | 60 searches per minute                                                                  | `src/sharing/sharing.ts`       |
| `share:search-day:<userId>`           | 2000 searches per day                                                                   | `src/sharing/sharing.ts`       |
| `link:session:<ip>`                   | 60 per 10 minutes                                                                       | `src/sharing/links.ts`         |
| `link:guests:<linkId>`                | 50 new guests per hour                                                                  | `src/sharing/links.ts`         |
| `keys:relay:<userId>`                 | 20 key relays per 10 minutes                                                            | `src/keys/relays.ts`           |

The IP-keyed limits use `ClientAddress`, the same address as Better Auth's.

### Circuit breaker

`CircuitBreaker` (one per process, shared by the AI gateway and transcription relay) opens a provider's circuit after 5 consecutive failures; while open, requests fail fast with 503 `upstream_unavailable` and `Retry-After`. After 30 s requests go through again; one success closes it, one more failure reopens it. State is per node on purpose.

---

## 7. Email

### Code map

| File                     | What it holds                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `src/email/mailer.ts`    | `Mailer.send(email)`, `Email` (`to`, `subject`, `text`, optional `html`), `EmailError`. |
| `src/email/outbox.ts`    | `EmailOutbox`: `send` (queue) and `registerWorker(mailer)`.                             |
| `src/email/templates.ts` | `EmailTemplates`: `verifyEmail`, `welcome`, `resetPassword`, `shareInvite`, `invite`.   |

### Flow

1. Better Auth's callbacks in `createAuth` (`sendVerificationEmail`, `sendResetPassword`), `Accounts.sendInvite` and `Sharing` build an `Email` from a template and call `outbox.send`.
2. `EmailOutbox.send` seals the whole email as JSON with `SecretBox.seal(…, "job:email")` and enqueues `email.send` with `{ sealed }` (up to 8 attempts with backoff). Emails carry one-time invite, confirmation and reset links, so the plaintext never touches the job table.
3. On nodes with the `worker` role, the registered worker (concurrency 8, lease 60 s) opens the payload and calls `Mailer.send`.
4. `Mailer.send` reads `email.transport` and `email.from` on each send (default From: `<server.name> <no-reply@localhost>`):
   - `log`: in development (`NODE_ENV=development`) prints the email, links included, to the console; otherwise logs a warning with `to` and `subject` only (the logger fingerprints `to`).
   - `smtp`: nodemailer with `email.smtpUrl`; `requireTLS` for `smtp://`, implicit TLS for `smtps://`.
   - `resend` / `postmark`: `fetch` to their APIs with `email.apiKey` (Postmark in `X-Postmark-Server-Token`, Resend as a bearer), 15 s timeout.
   - Failures throw `EmailError` with a message saying what to fix, and the job retries.

Templates are plain text first, with an HTML version of the same words and the link as a button; no tracking pixels or remote images. Copy is sentence case and says why the person got the email.

### Invariants

- Never enqueue an unsealed email or put a link in a log field. Use `EmailOutbox`, not `Mailer`, from request paths.
- The development console print only happens when `NODE_ENV` is `development` (`printInDevelopment` in `Services.create`).

---

## 8. Security and privacy summary for this area

- The server never sees note content or encryption keys. Resetting two-factor never touches keys. Resetting a password deletes the password unlock and marks the account for a key rotation; the notes stay, and the reset email says how to unlock them.
- The server never sees passwords (OPAQUE), and can't test guesses against a stored record without running the protocol, which `auth.passwordAttempts` limits per account. Tokens, cookies, passwords, OPAQUE messages and proofs, two-factor secrets, passkey material and setup codes are never logged, returned or audited. `Logger` redacts fields whose names contain `password`, `secret`, `token`, `authorization`, `cookie`, `key` and others, and fingerprints `email` fields and any value that is an email address (`src/logger.ts`).
- Secret settings and queued emails are sealed with `SecretBox`, each bound to its context.
- Better Auth reads the client address only from `x-cilica-client-ip`, which the server sets itself.
- Admin endpoints of the Better Auth admin plugin stay disabled; impersonation is never available.
- Accounts created outside provisioning always get role `user` and always pass the sign-up policy.

## 9. Tests

| Test file                                                              | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/auth.test.ts`                                                    | Sign-up policy (invite refuses, domains allow and refuse, provisioning bypasses); a password sign-in records `password` and its time, each endpoint's method, older sessions count as a password; the device-code endpoints are gone.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `test/desktop-sign-in.test.ts`                                         | Redirect sign-in: allow ends in the app's own working bearer session (not the browser's), which carries over the browser session's sign-in method and time and ends no later; cancel returns `access_denied` without a code; a code works once and only with its verifier (a wrong one burns it); the redirect must match; expired codes and suspended accounts are refused; answering needs a session; wrong client, `plain`, a malformed challenge or state, and non-loopback redirects are refused; `loopbackRedirect` accepts only `127.0.0.1` and `[::1]` listeners; the page is served and is a return page; codes, verifiers, challenges, states and tokens never reach a log line. |
| `test/client-ip.test.ts`                                               | `ClientAddress` with no proxies, one and two proxies, malformed headers, `CILICA_CLIENT_IP_HEADER`; config parsing for trusted proxies; Better Auth recording the resolved address, not client headers; `AuthRateLimitStore` counting across nodes (Valkey with `TEST_VALKEY_URL`).                                                                                                                                                                                                                                                                                                                                                                                                        |
| `test/entitlements.test.ts`                                            | Default plan, add-on stacking, grace then lapse, organisation plans covering members, `/api/v1/me`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `test/settings.test.ts`                                                | Secrets sealed and never shown, validation, env locking, every change audited and the audit log append-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `test/limits.test.ts`                                                  | Both limiters' windows and slots, the circuit breaker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `test/passwords.test.ts`                                               | OPAQUE sign-in end to end (export keys match registration), wrong and unknown emails, proofs single use and bound to their account, two-factor, the per-account attempt limit, `auth.password` off, plaintext and forged registrations refused, sign-up needing a confirmed email, admin invites, password unlock certificates and rotation, reset and change removing the unlock and marking a rotation, nothing secret in logs.                                                                                                                                                                                                                                                          |
| `test/manage.test.ts`                                                  | Provisioning by a billing service and granting a plan; role limits; first-run setup refusing a plain password, making one owner, then closing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `test/admin.test.ts`                                                   | Account detail without tokens or keys; resetting two-factor (destructive and audited); a real two-factor sign-in records `two-factor`, an admin's first two-factor or passkey is emailed (nothing sensitive in it) and audited and nobody else's is, turning it on doesn't strengthen the session that did it, an admin with a factor can't enrol another from a password-only session, and `/update-session` can't set the record.                                                                                                                                                                                                                                                        |
| `test/passkeys.test.ts`                                                | Removing an unlocking passkey through Better Auth's own endpoint marks the account (the before-hook).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `test/secret-box.test.ts`, `test/logger.test.ts`, `test/queue.test.ts` | Sealing used by settings and the outbox, log redaction, the job queue the outbox and purge use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Tests set `NODE_ENV=test`, which turns off Better Auth's rate limits. See `docs/testing.md` for the harness.

## 10. Making changes

**Add a sign-in method or Better Auth plugin.** Configure it in `createAuth`; add a setting to turn it off if operators should be able to, and refuse it in `hooks.before` the way `auth.password` does; add a rate-limit rule for its paths; reflect it in `CapabilitiesDocument.signIn`; run `bun run db:auth-schema` then `bun run db:generate`. Disable any plugin endpoint the server's own admin API replaces.

**Add a hook.** Use `hooks.before`/`after` or `databaseHooks`; throw `APIError` with a message for people. Remember other plugins' header changes (bearer) apply after the before-hook, so look the session up with `instance.api.getSession` as the passkey hook does.

**Create accounts from new code.** Go through `Accounts.provision` (audited, provisioning flag, duplicate check). Never call `asProvisioning` from a public route, and never write `user` rows directly.

**Add a setting.** Add it to `SETTINGS` in `src/settings/catalog.ts` with a schema, default, description, `secret: true` if it is a credential, and an `env` name if operators should be able to fix it. It appears in the dashboard and management API automatically. Read it with `settings.get("key")`; remember the value may be up to 5 s stale on other nodes. If clients need it before sign-in, add it to the capabilities document.

**Add a plan feature.** Add it to `PlanFeatures` (`src/db/schema/plans.ts`), `featuresSchema` (`src/plans/plan-admin.ts`), `FeatureName` (`src/capabilities/capabilities.ts`) and the dashboard's feature list (`src/admin/client/pages/plans.tsx`). Decide what plans that lack the key should get (sharing uses `features.x ?? features.sharing`), and if existing plans must gain it, write a data migration as `0008_sharing.sql` did. Check it in the owning service with `entitlements.forUser`, refusing with a 402 written for people. Register a capabilities probe if the server can be without it.

**Add a quota.** Add it to `PlanQuotas` and `quotasSchema`; missing must mean unlimited. Enforce it where the resource is created.

**Add a rate limit.** Call `limiter.hit("<area>:<what>:<subject>", max, windowMs)` with a key namespace not used elsewhere, and throw `HttpError.tooManyRequests`. Key per account where possible and per `ClientAddress` for anonymous routes. Add it to the table in section 6.

**Add an email.** Add a method to `EmailTemplates` using `actionEmail`, and send it with `outbox.send`. Never send directly with `Mailer` from a request.

**Gotchas.**

- Rate limits are off under `NODE_ENV=test`; test limits through the `Limiter` or `AuthRateLimitStore` directly.
- `cookieCache` must stay off, or suspensions stop applying at once.
- `src/db/schema/auth.ts` is generated; `scripts/auth-cli.ts` must be able to build `createAuth` without a database.
- An env-fixed setting can't be changed through the API; the error says so.
- Entitlement changes must go through `PlanAdmin` so devices and webhooks hear about them.

## Notes on the current code

Things that look inconsistent, recorded so a future change can decide; none are fixed here.

- The `backup` plan feature is never checked, and `sync` and `backup` have no capabilities probes.
- `EmailTemplates.invite` is not used anywhere.
