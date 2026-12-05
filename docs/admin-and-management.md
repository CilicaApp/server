# Admin dashboard and management API

The server has two ways to administer it, and they run the same code:

- **The admin dashboard** at `/admin`: a React app built into the server, for people with an admin role.
- **The management API** at `/api/manage/v1`: the same actions for other systems, signed in with API keys. Cilica's billing service is one of these. It lives outside this repository and uses this API to create accounts and grant plans. Nothing payment-related is in the server.

Each administrative action is written once, as an **operation** (`src/manage/operations/*.ts`). `ManagementRouter` (`src/manage/router.ts`) serves every operation through two front doors: `/api/manage/v1` for API keys and `/api/admin` for the dashboard. Because both doors use the same operations, every dashboard action also exists in the API, and every API action exists for the dashboard.

Related docs: [architecture.md](architecture.md) (how the app is wired), [auth-and-accounts.md](auth-and-accounts.md) (Better Auth, sessions, passkeys, two-factor, accounts), [sync-keys-and-sharing.md](sync-keys-and-sharing.md) (what the sharing and account operations act on), [gateways-and-tasks.md](gateways-and-tasks.md) (AI and transcription providers, remote tasks, jobs), [making-changes.md](making-changes.md), [testing.md](testing.md). Plan sections §13 (dashboard) and §14 (management API) in the app repo's `docs/proposals/server-plan.md` set out the design.

## Contents

- [How a request flows](#how-a-request-flows)
- [Code map](#code-map)
- [Scopes and admin roles](#scopes-and-admin-roles)
- [The admin door: who may use the dashboard](#the-admin-door-who-may-use-the-dashboard)
- [Where the dashboard is served](#where-the-dashboard-is-served)
- [The API key door](#the-api-key-door)
- [Operations](#operations)
- [Auditing](#auditing)
- [The dashboard client](#the-dashboard-client)
- [The design system](#the-design-system)
- [Data](#data)
- [Security and privacy invariants](#security-and-privacy-invariants)
- [Settings and environment](#settings-and-environment)
- [Tests](#tests)
- [Making changes](#making-changes)

## How a request flows

```
Dashboard (browser, cookie)          Billing service (Bearer cilica_…)
        │                                        │
   /api/admin/*                           /api/manage/v1/*
        │                                        │
 adminRoutes(): origin check,             apiKeyRoutes(): key, address,
 admin session (12 h), strong             optional HMAC signature
 sign-in required                                │
        └──────────────┬─────────────────────────┘
                       ▼
        mount(): scope check → step-up (admin door, destructive)
                 → zod validation → Idempotency-Key replay
                 → operation.handler({ services, actor, input })
                       ▼
        services (Accounts, PlanAdmin, ApiKeys, Settings…)
        make the change and call AuditLog.record(actor, …)
```

Both doors build a `Caller` (`actor`, `scopes`, and for admins `signedInAt`), then the shared `mount()` loop in `ManagementRouter` runs the operation. The `actor` (`{ type: "user" | "service", id, ip, requestId }`) is passed down to the services, which record it in the audit log.

## Code map

| File                                     | What it holds                                                                                                                                                                                                                                            |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/manage/operation.ts`                | `Operation` interface and the `operation()` helper that infers types from zod schemas. `AnyOperation` for lists.                                                                                                                                         |
| `src/manage/operations/index.ts`         | `OPERATIONS`: every operation, concatenated from the files below.                                                                                                                                                                                        |
| `src/manage/operations/accounts.ts`      | `accountOperations`: list, create, get, update, suspend, restore, sign out, devices, sessions, reset two-factor, resend verification, export, delete, usage.                                                                                             |
| `src/manage/operations/organizations.ts` | `organizationOperations`.                                                                                                                                                                                                                                |
| `src/manage/operations/plans.ts`         | `planOperations`: plans and entitlements (grants).                                                                                                                                                                                                       |
| `src/manage/operations/integrations.ts`  | `integrationOperations`: service accounts, API keys, webhooks and deliveries.                                                                                                                                                                            |
| `src/manage/operations/providers.ts`     | `providerOperations`: AI providers and models, transcription providers.                                                                                                                                                                                  |
| `src/manage/operations/system.ts`        | `systemOperations`: settings, audit log, failed jobs, admins.                                                                                                                                                                                            |
| `src/manage/operations/insights.ts`      | `insightOperations`: overview, system, usage summary, job queues (all backed by `ServerInsights`).                                                                                                                                                       |
| `src/manage/operations/tasks.ts`         | `taskOperations`: remote tasks and the task runner's key.                                                                                                                                                                                                |
| `src/manage/operations/sharing.ts`       | `sharingOperations`: shared notes and links by metadata, and revoking a link.                                                                                                                                                                            |
| `src/manage/router.ts`                   | `ManagementRouter`: `apiKeyRoutes()`, `adminRoutes()`, `GET /api/admin/me`, `mount()` (scope, step-up, validation, idempotency), `openApi()`. Constants `ADMIN_SESSION_MS` (12 h), `STEP_UP_MS` (5 min), `IDEMPOTENCY_MS` (24 h).                        |
| `src/manage/scopes.ts`                   | `SCOPES` (every permission) and `ROLE_SCOPES` (what each admin role holds).                                                                                                                                                                              |
| `src/manage/api-keys.ts`                 | `ApiKeys`: service accounts, key creation and revocation, `verify()` (key, expiry, address allowlist), `verifySignature()` (HMAC).                                                                                                                       |
| `src/manage/insights.ts`                 | `ServerInsights`: `overview()`, `system()`, `usage()`, `queues()`; counts and timings only. Also `uuidv7Floor` (time ranges as primary-key ranges).                                                                                                      |
| `src/admin/access.ts`                    | `PAGES` (every dashboard page, its path, sidebar group and the scopes that open it), `Access` (what a role can do and see), `ROLE_NAMES`, `roleFor()`, `rolesWith()`. Shared by the server's tests and the browser; must not import server-only modules. |
| `src/admin/pages.ts`                     | `AdminPages` (serves the bundled dashboard under `/admin`) and `adminExposure()` (the separate admin port).                                                                                                                                              |
| `src/admin/client/`                      | The dashboard's React app. See [The dashboard client](#the-dashboard-client).                                                                                                                                                                            |
| `src/account/setup.ts`                   | `Setup`: first-run owner creation at `/api/setup` with a one-time code.                                                                                                                                                                                  |
| `src/audit/audit-log.ts`                 | `AuditLog.record()` / `list()`, `Actor`, `SYSTEM`.                                                                                                                                                                                                       |
| `src/auth/roles.ts`                      | `ADMIN_ROLES` (`owner`, `admin`, `support`, `billing`) and `AdminRole`. Everyone else has role `user`.                                                                                                                                                   |
| `src/http/app.ts`                        | Mounts `/api/manage/v1` always, and `/api/admin` plus `AdminPages` only when `config.adminOrigin` is set. Installs `adminExposure(config)`.                                                                                                              |
| `src/main.ts`                            | Starts the second listener on `CILICA_ADMIN_PORT`, and logs the setup link on a fresh server.                                                                                                                                                            |

## Scopes and admin roles

`SCOPES` in `src/manage/scopes.ts` is the full list of permissions:

`accounts:read`, `accounts:write`, `organizations:read`, `organizations:write`, `plans:read`, `plans:write`, `entitlements:read`, `entitlements:write`, `usage:read`, `sharing:read`, `sharing:moderate`, `webhooks:manage`, `service-accounts:manage`, `settings:read`, `settings:write`, `audit:read`, `jobs:read`, `jobs:write`, `admins:manage`.

An API key holds any subset (chosen when the key is made). An admin's role grants a fixed set, from `ROLE_SCOPES`:

| Role      | Scopes                                                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `owner`   | All of them.                                                                                                                 |
| `admin`   | All except `admins:manage`.                                                                                                  |
| `support` | Every `:read` scope, nothing else.                                                                                           |
| `billing` | `accounts:read`, `organizations:read`, `plans:read`, `plans:write`, `entitlements:read`, `entitlements:write`, `usage:read`. |

The dashboard derives everything it shows from the same table, through `Access` in `src/admin/access.ts`:

- `Access.pages()` returns the `PAGES` the role can open (a page opens if the role holds any one of its `scopes`). Pages the role can't open are left out of the sidebar entirely.
- Inside a page, actions the role can't take are shown locked, naming the least powerful role that can (`roleFor(scope)`), with a tooltip from `lockHint()` in `src/admin/client/pages/common.tsx` ("Only Billing and Admin roles can change plans."). `useLockedItem()` wraps menu items this way.

The server still enforces scopes on every request; the dashboard's hiding is only for clarity.

## The admin door: who may use the dashboard

`ManagementRouter.adminRoutes()`, mounted at `/api/admin`, checks in this order:

1. **Origin on writes.** Any non-GET request must carry an `Origin` equal to the public origin or the admin origin, or it gets a 403 ("This request didn't come from the dashboard…"). This is defence in depth beside SameSite cookies.
2. **`GET /api/admin/me`** answers next, before the strong sign-in check, so an admin without a passkey or two-factor learns what's missing. It returns `id`, `email`, `name`, `role`, `scopes`, `signedInAt`, `signInMethod` (how this session signed in: `password`, `passkey` or `two-factor`), `expiresAt` (sign-in + 12 hours), `freshUntil` (sign-in + 5 minutes), `signIn: { passkeys, twoFactor, password }`, `serverName` (the `server.name` setting), `serverVersion` and `publicUrl` (the origin apps connect to), the last three for the sidebar's server menu.
3. **Admin session** (`adminSession()`): there must be a Better Auth session (401 "Sign in to the dashboard to continue."), the user's role must be one of `ADMIN_ROLES` (403), and the session must have signed in within `ADMIN_SESSION_MS` = 12 hours (401 `admin_session_expired`). The 12 hours count from the session's `signed_in_at` (see "Sessions" in [auth-and-accounts.md](auth-and-accounts.md)), not from last use; a desktop app session keeps the sign-in time of the browser session that handed it over.
4. **Strong sign-in.** This session must have signed in with a passkey or two-factor (`session.sign_in_method`), not just the account have one: a reset password signs in with only that, whatever the account has set up. Otherwise every other route answers 403: `strong_sign_in_required` ("Set up a passkey or two-factor sign-in…") when the account has neither, or `step_up_required` ("Confirm it's you with your passkey or two-factor code…") when it has one, which the dashboard answers with its step-up dialog. Owner-only actions (`admins:manage`) sit behind this check like everything else, so a password-only session of an owner can't change roles or email settings. Sessions from before the sign-in record count as a password, so every admin confirms once after upgrading.
5. **Scope** (in `mount()`): the role must hold the operation's `scope`, or 403 "This needs the … permission."
6. **Step-up for destructive operations.** On the admin door, an operation with `destructive: true` needs a sign-in less than `STEP_UP_MS` = 5 minutes old, or 403 `step_up_required` ("Confirm it's you to continue…").

The dashboard handles step-up for the admin: `call()` in `src/admin/client/api.ts` catches `step_up_required`, opens `StepUpDialog` (`src/admin/client/identity.tsx`), and on success sends the request once more. Confirming means signing in again (passkey first, password and authenticator code as the fallback; the password alone is offered only with two-factor, since it wouldn't pass the strong sign-in check). `finishConfirmation()` checks the fresh session belongs to the same admin (otherwise it signs out with `wrong_account`) and revokes the session it replaced. A fresh sign-in also restarts the 12-hour clock, which is how "Stay signed in" in the sidebar foot works.

**First-run setup.** A server with no owner logs a one-time setup URL (`/admin/setup?code=…`, from `Setup.issueCode()` in `src/main.ts`, on nodes with the `api` role only); `cilica-server setup-code` prints a new one. Until there's an owner, the server's root also redirects to `/admin/setup` (see `WebPages` in [web-pages.md](web-pages.md)). The dashboard's `SetupPage` posts the code with the owner's name, email and password to `POST /api/setup`. Only a hash of the code is stored (setting key `setup.code`), it lasts 24 hours, and setup closes for good once an owner exists. The new owner is then asked to add a passkey or two-factor before the dashboard opens.

## Where the dashboard is served

`config.adminOrigin` (`src/config.ts`) decides whether and where the dashboard exists:

| Configuration                    | Result                                                                                                                                                                     |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CILICA_ADMIN_ENABLED=false`     | `adminOrigin` is `undefined`. `/admin` and `/api/admin` are not mounted. The management API stays.                                                                         |
| Default (no `CILICA_ADMIN_PORT`) | The dashboard is on the public port at `/admin`; `adminOrigin` is the public URL.                                                                                          |
| `CILICA_ADMIN_PORT` set          | `src/main.ts` starts a second `Bun.serve` on `CILICA_HOST:CILICA_ADMIN_PORT` with the same Hono app. `adminOrigin` is `CILICA_ADMIN_URL`, or the public host on that port. |

With an admin port, `adminExposure(config)` in `src/admin/pages.ts` sorts requests by **which listener took them** (the `port` of the Bun server passed as Hono's `env`), never by a header:

- On the admin port, only `/admin`, `/api/admin`, `/api/auth`, `/api/setup`, `/healthz` and the development reload paths (`/__dev`) answer.
- On the public port, `/admin` and `/api/admin` answer 404. Everything else is unchanged, including `/api/manage/v1`.

Config validation refuses `CILICA_ADMIN_PORT` equal to `CILICA_PORT`. Cilica Cloud keeps the admin port on its internal network.

Passkeys are registered with `rpID` = the public URL's hostname (`src/auth/auth.ts`), and the admin origin is added to Better Auth's trusted origins. So `CILICA_ADMIN_URL` must be the same host or a subdomain of `CILICA_PUBLIC_URL`, or passkey sign-in to the dashboard won't work. `Config.load` refuses to start otherwise.

**Serving the bundle.** `AdminPages` wraps the HTML import `src/admin/client/index.html` in an `HtmlBundle` with `base: "/admin"` (see [web-pages.md](web-pages.md#how-the-pages-are-built-and-served) for how `HtmlBundle` works). Routes: `GET /admin/<asset>` (content-hashed files matching `ASSET_ROUTE`) and the same document at `GET /admin` and every path below it, so client-side routes work on reload. The document gets `PAGE_CSP` (everything from this origin: no inline scripts or styles, no third-party requests, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'`), `cache-control: no-store` and `x-frame-options: DENY`. Assets are cached for a year outside development. Fonts (Inter and Geist Mono, `src/admin/client/styles/fonts.css`) are bundled, so the dashboard makes no third-party requests.

## The API key door

`ManagementRouter.apiKeyRoutes()`, mounted at `/api/manage/v1`:

- `GET /api/manage/v1/openapi.json` is public, so integrators can read it before they have a key.
- Every other route needs `Authorization: Bearer cilica_<prefix>.<secret>`. `ApiKeys.verify(key, ip)` looks the key up by prefix, compares the SHA-256 of the secret in constant time, and refuses a revoked key, an expired key, a key of a disabled service account, or a key used from outside its address allowlist. **Every failure gives the same 401**, so callers can't tell which part was wrong. `lastUsedAt` is updated at most once a minute.
- **Address allowlists.** `allowedIps` holds CIDR ranges (or bare addresses); empty means anywhere. Ranges are validated when the key is made (`parseCidr`, a 400 naming the bad range) and checked with `node:net` `BlockList`; IPv4-mapped IPv6 addresses (`::ffff:…`) are normalised. The client address comes from `ClientAddress.fromConfig(config)` (`src/http/client-ip.ts`), which honours `CILICA_TRUSTED_PROXIES` and `CILICA_CLIENT_IP_HEADER`; see [architecture.md](architecture.md).
- **Request signing** (optional per key, `requireSignature`). The caller sends `X-Cilica-Timestamp` (milliseconds) and `X-Cilica-Signature` = hex HMAC-SHA256 with the key's signing secret over `"<timestamp>\n<METHOD>\n<path with query>\n<sha256 hex of body>"`. Timestamps more than 5 minutes off are refused. The signing secret is stored sealed with `SecretBox` (context `api-key-signing:<prefix>`) because the server must recompute it.
- **Idempotency.** Any write may send `Idempotency-Key`; a repeat with the same key and same request returns the stored first response, and the same key with a different request is a 409 `idempotency_mismatch`. Through the API, destructive operations **require** an `Idempotency-Key` (400 otherwise). Records are keyed by `(actor, key)` in `idempotency_record` and deleted after 24 hours (lazily, on the next replay check). The admin door also honours the header but doesn't require it.
- **Key rotation** has no special operation: make a new key, switch to it, revoke the old one. A key's secret and signing secret are only in the response to `apiKeys.create`.

**OpenAPI.** `ManagementRouter.openApi()` builds an OpenAPI 3.1 document from `OPERATIONS`: path params from `:name`, query params and request bodies from the zod schemas (`z.toJSONSchema`, input side), responses from `response` schemas when given, an `Idempotency-Key` header on writes (required when destructive), `operationId` = the operation's `id`, `tags` = the first segment of the id, and `x-cilica-scope` = its scope. Every error response is `{ error: { code, message, requestId } }`.

## Operations

An operation (`Operation` in `src/manage/operation.ts`) has:

| Field                                 | Meaning                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `id`                                  | Stable dotted id, the OpenAPI `operationId` (for example `accounts.list`).                                                     |
| `method`, `path`                      | HTTP method and path below the API root, with `:name` params. The same path is served under `/api/manage/v1` and `/api/admin`. |
| `summary`                             | One sentence, shown in the OpenAPI document. Written for people.                                                               |
| `scope`                               | The one scope it needs.                                                                                                        |
| `destructive`                         | Dashboard: fresh sign-in (5 minutes). API: `Idempotency-Key` required.                                                         |
| `params`, `query`, `body`             | zod schemas. Invalid input is a 400 naming the field (`parse()` in the router). No schema means `{}`.                          |
| `response`                            | Optional zod schema for the OpenAPI document only.                                                                             |
| `status`                              | 200 (default), 201 or 202. A handler that returns `undefined` answers 204.                                                     |
| `handler({ services, actor, input })` | Does the work. Must pass `actor` to whatever records the audit entry.                                                          |

Every operation, as of this writing. Paths are below `/api/manage/v1` (or `/api/admin`). "D" marks destructive ones.

**Accounts** (`accounts.ts`)

| id                            | Method and path                          | Scope          | What it does                                                                                                                                                                                                                                                            |
| ----------------------------- | ---------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts.list`               | `GET /accounts`                          | accounts:read  | List or search accounts, newest first (`search`, `role`, `suspended`, `before`, `limit` up to 200).                                                                                                                                                                     |
| `accounts.create`             | `POST /accounts`                         | accounts:write | Create an account and email an invite to choose a password (`sendInvite`, default true; the link lasts 7 days). A `role` other than `user` also needs admins:manage (403). `account.created` comes from Better Auth's after-create hook, as for every new account. 201. |
| `accounts.get`                | `GET /accounts/:id`                      | accounts:read  | One account with its entitlements, device count and storage used.                                                                                                                                                                                                       |
| `accounts.update`             | `PATCH /accounts/:id`                    | accounts:write | Change the name.                                                                                                                                                                                                                                                        |
| `accounts.suspend`            | `POST /accounts/:id/suspend`             | accounts:write | Suspend with a `reason` and sign out everywhere. Emits `account.suspended`.                                                                                                                                                                                             |
| `accounts.restore`            | `POST /accounts/:id/restore`             | accounts:write | Lift a suspension. Emits `account.restored`.                                                                                                                                                                                                                            |
| `accounts.signOut`            | `POST /accounts/:id/sign-out`            | accounts:write | Sign out of every device.                                                                                                                                                                                                                                               |
| `accounts.devices`            | `GET /accounts/:id/devices`              | accounts:read  | Devices: names, platforms, last seen. Never keys.                                                                                                                                                                                                                       |
| `accounts.sessions`           | `GET /accounts/:id/sessions`             | accounts:read  | Sessions: started, address, browser or app. Never tokens.                                                                                                                                                                                                               |
| `accounts.resetTwoFactor` (D) | `POST /accounts/:id/reset-two-factor`    | accounts:write | Turn off two-factor for someone who lost their authenticator.                                                                                                                                                                                                           |
| `accounts.resendVerification` | `POST /accounts/:id/resend-verification` | accounts:write | Email the confirmation link again.                                                                                                                                                                                                                                      |
| `accounts.export`             | `GET /accounts/:id/export`               | accounts:read  | All the server's metadata about an account, including its last 200 audit entries. Audited as `account.export`.                                                                                                                                                          |
| `accounts.delete` (D)         | `DELETE /accounts/:id`                   | accounts:write | Schedule a purge of everything the server holds for the account (`AccountPurge.schedule`). 202. 409 `last_owner` for the server's or an organisation's only owner.                                                                                                      |
| `accounts.usage`              | `GET /accounts/:id/usage`                | usage:read     | Storage now, AI credits and transcription seconds for a month (`period=YYYY-MM`, UTC, default this one).                                                                                                                                                                |

**Organisations** (`organizations.ts`)

| id                           | Method and path                             | Scope               | What it does                                                               |
| ---------------------------- | ------------------------------------------- | ------------------- | -------------------------------------------------------------------------- |
| `organizations.list`         | `GET /organizations`                        | organizations:read  | List, newest first.                                                        |
| `organizations.create`       | `POST /organizations`                       | organizations:write | Create with its first owner. Give it a plan with `PUT /entitlements`. 201. |
| `organizations.get`          | `GET /organizations/:id`                    | organizations:read  | One organisation with members and plan.                                    |
| `organizations.addMember`    | `POST /organizations/:id/members`           | organizations:write | Add someone, within the plan's seats.                                      |
| `organizations.removeMember` | `DELETE /organizations/:id/members/:userId` | organizations:write | Remove someone; they keep their account.                                   |
| `organizations.delete` (D)   | `DELETE /organizations/:id`                 | organizations:write | Delete; members keep their accounts and own plans.                         |

**Plans and entitlements** (`plans.ts`)

| id                    | Method and path            | Scope              | What it does                                                                                                                          |
| --------------------- | -------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `plans.list`          | `GET /plans`               | plans:read         | Every plan and add-on, archived last.                                                                                                 |
| `plans.create`        | `POST /plans`              | plans:write        | Create a plan or add-on; a missing quota means unlimited. 201.                                                                        |
| `plans.update`        | `PATCH /plans/:id`         | plans:write        | Change a plan; everyone on it gets the change at once.                                                                                |
| `plans.setDefault`    | `POST /plans/:id/default`  | plans:write        | The plan for accounts without an entitlement.                                                                                         |
| `plans.archive` (D)   | `POST /plans/:id/archive`  | plans:write        | Archive; its grants stop counting.                                                                                                    |
| `entitlements.list`   | `GET /entitlements`        | entitlements:read  | Grants for one account or organisation, and what it can use as a result.                                                              |
| `entitlements.grant`  | `PUT /entitlements`        | entitlements:write | Grant a plan, or update the existing grant of the same plan. The billing service calls this each period to move `validUntil` forward. |
| `entitlements.revoke` | `DELETE /entitlements/:id` | entitlements:write | Remove a grant.                                                                                                                       |

**Integrations** (`integrations.ts`)

| id                            | Method and path                       | Scope                   | What it does                                                                                                                                                                         |
| ----------------------------- | ------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `serviceAccounts.list`        | `GET /service-accounts`               | service-accounts:manage | Service accounts and their keys, never secrets.                                                                                                                                      |
| `serviceAccounts.create`      | `POST /service-accounts`              | service-accounts:manage | Create one. 201.                                                                                                                                                                     |
| `serviceAccounts.disable` (D) | `POST /service-accounts/:id/disable`  | service-accounts:manage | Its keys stop working at once.                                                                                                                                                       |
| `apiKeys.create` (D)          | `POST /service-accounts/:id/keys`     | service-accounts:manage | Make a key (`scopes`, `allowedIps`, `requireSignature`, `expiresAt`). Only scopes the caller holds (403 naming the rest). The key and signing secret are only in this response. 201. |
| `apiKeys.revoke` (D)          | `DELETE /api-keys/:id`                | service-accounts:manage | Revoke a key.                                                                                                                                                                        |
| `webhooks.list`               | `GET /webhooks`                       | webhooks:manage         | Endpoints. Secrets only shown when made or rotated.                                                                                                                                  |
| `webhooks.create`             | `POST /webhooks`                      | webhooks:manage         | Add an endpoint; deliveries are signed in the Standard Webhooks format. 201.                                                                                                         |
| `webhooks.update`             | `PATCH /webhooks/:id`                 | webhooks:manage         | Change address, events, description, or turn off and on.                                                                                                                             |
| `webhooks.rotateSecret` (D)   | `POST /webhooks/:id/rotate-secret`    | webhooks:manage         | Replace the signing secret.                                                                                                                                                          |
| `webhooks.delete` (D)         | `DELETE /webhooks/:id`                | webhooks:manage         | Remove an endpoint and its deliveries.                                                                                                                                               |
| `webhooks.deliveries`         | `GET /webhooks/:id/deliveries`        | webhooks:manage         | Recent deliveries, newest first.                                                                                                                                                     |
| `webhooks.replay`             | `POST /webhook-deliveries/:id/replay` | webhooks:manage         | Send a delivery again.                                                                                                                                                               |

**AI and transcription providers** (`providers.ts`; behaviour in [gateways-and-tasks.md](gateways-and-tasks.md))

| id                                  | Method and path                          | Scope          | What it does                                                                                       |
| ----------------------------------- | ---------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------- |
| `aiProviders.list`                  | `GET /ai/providers`                      | settings:read  | Providers and their models. Keys show only whether they're set.                                    |
| `aiProviders.create`                | `POST /ai/providers`                     | settings:write | Add Anthropic, an OpenAI-compatible service or Ollama. 201.                                        |
| `aiProviders.update`                | `PATCH /ai/providers/:id`                | settings:write | Name, address, on and off.                                                                         |
| `aiProviders.setKey` (D)            | `PUT /ai/providers/:id/key`              | settings:write | Replace the key, or remove it with `null`.                                                         |
| `aiProviders.delete` (D)            | `DELETE /ai/providers/:id`               | settings:write | Remove with its models.                                                                            |
| `aiProviders.test`                  | `POST /ai/providers/:id/test`            | settings:write | Check it answers and accepts the key.                                                              |
| `aiModels.create`                   | `POST /ai/models`                        | settings:write | Offer a model with its credits per million tokens. 201.                                            |
| `aiModels.update`                   | `PATCH /ai/models/:id`                   | settings:write | Upstream name, display name, pricing, order, on and off.                                           |
| `aiModels.delete` (D)               | `DELETE /ai/models/:id`                  | settings:write | Stop offering a model.                                                                             |
| `transcriptionProviders.list`       | `GET /transcription/providers`           | settings:read  | Providers; the enabled default is where audio goes.                                                |
| `transcriptionProviders.create`     | `POST /transcription/providers`          | settings:write | Add Soniox, Deepgram, AssemblyAI, OpenAI or OpenAI-compatible. The first becomes the default. 201. |
| `transcriptionProviders.update`     | `PATCH /transcription/providers/:id`     | settings:write | Settings, on and off, make default.                                                                |
| `transcriptionProviders.setKey` (D) | `PUT /transcription/providers/:id/key`   | settings:write | Replace or remove the key.                                                                         |
| `transcriptionProviders.delete` (D) | `DELETE /transcription/providers/:id`    | settings:write | Remove; open streams finish.                                                                       |
| `transcriptionProviders.test`       | `POST /transcription/providers/:id/test` | settings:write | Check it answers and accepts the key.                                                              |

**Settings, audit, jobs and admins** (`system.ts`)

| id                   | Method and path               | Scope          | What it does                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ----------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings.list`      | `GET /settings`               | settings:read  | Every runtime setting; secrets show only whether they're set, env-fixed ones name the variable. `webEditorInstalled` says whether there's a web editor build to serve.                                                                                                                                                       |
| `settings.update`    | `PUT /settings/:key`          | settings:write | Change one setting (`{ value }`). `:key` must be a key of `SETTINGS` in `src/settings/catalog.ts`; a `SettingError` becomes 400 `invalid_setting`. `email.*` also needs admins:manage (403): whoever controls email controls password resets. The dashboard shows the Email section read-only to other roles (`writeScope`). |
| `audit.list`         | `GET /audit`                  | audit:read     | The audit log, newest first, filtered by `targetType`, `targetId`, `actorId`, paged by `before`, with names for the people and service accounts in it.                                                                                                                                                                       |
| `jobs.failed`        | `GET /jobs/failed`            | jobs:read      | The last 200 jobs that used every attempt.                                                                                                                                                                                                                                                                                   |
| `jobs.retry`         | `POST /jobs/failed/:id/retry` | jobs:write     | Put a failed job back on its queue. Audited as `job.retry`.                                                                                                                                                                                                                                                                  |
| `admins.list`        | `GET /admins`                 | admins:manage  | Everyone whose role isn't `user`.                                                                                                                                                                                                                                                                                            |
| `admins.setRole` (D) | `PUT /admins/:id/role`        | admins:manage  | Give or take an admin role; their sessions end. Refuses to demote the only owner (409 `last_owner`).                                                                                                                                                                                                                         |

**Web editor** (`web-editor.ts`, backed by `WebEditorUpdates`; turning it on and automatic updates are the settings `webEditor.enabled` and `webEditor.autoUpdate`)

| id                | Method and path          | Scope          | What it does                                                                                                                                                                                                               |
| ----------------- | ------------------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webEditor.get`   | `GET /web-editor`        | settings:read  | Where the web editor stands: settings and their locks, `source` (`releases` or `folder`), the installed version, when the server last checked GitHub and the latest version it saw, work in progress, the last result.     |
| `webEditor.check` | `POST /web-editor/check` | settings:write | Queue a check for a newer release (or the install, when it's on but not installed); 202 with the status. 409 `web_editor_off` while it's off, `web_editor_folder` while a folder is served. Audited as `web_editor.check`. |

**Insights** (`insights.ts`, backed by `ServerInsights`)

| id              | Method and path    | Scope         | What it does                                                                                                                                                |
| --------------- | ------------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `overview.get`  | `GET /overview`    | accounts:read | Health of each service, headline counts, storage, sign-ups by week (12 weeks), job queue, what's left to set up. The dashboard shell polls it every minute. |
| `system.get`    | `GET /system`      | settings:read | Versions, migrations, this node's roles, where the dashboard is served, how many people.                                                                    |
| `usage.summary` | `GET /usage`       | usage:read    | AI credits and transcription seconds for a month, by day and the top 50 accounts.                                                                           |
| `jobs.queues`   | `GET /jobs/queues` | jobs:read     | Each queue's due, scheduled, running and failed jobs, and recurring schedules.                                                                              |

**Remote tasks** (`tasks.ts`; behaviour in [gateways-and-tasks.md](gateways-and-tasks.md))

| id                                | Method and path                        | Scope         | What it does                                                                                                |
| --------------------------------- | -------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------- |
| `remoteTasks.overview`            | `GET /remote-tasks`                    | jobs:read     | On and offered, task count, last 24 hours' runs by outcome, the runner's published key, runner node health. |
| `remoteTasks.runs`                | `GET /remote-tasks/runs`               | jobs:read     | Runs, newest first; filter by account or `status`, page with `before`.                                      |
| `remoteTasks.forAccount`          | `GET /accounts/:id/remote-tasks`       | accounts:read | An account's server-run tasks, never their name, prompt or scope.                                           |
| `remoteTasks.delete` (D)          | `DELETE /remote-tasks/:id`             | jobs:write    | Stop running a task and destroy its key.                                                                    |
| `remoteTasks.rotateRunnerKey` (D) | `POST /remote-tasks/runner-key/rotate` | jobs:write    | Give the runner a new key; every task waits for its owner to allow it.                                      |

**Sharing** (`sharing.ts`; behaviour in [sync-keys-and-sharing.md](sync-keys-and-sharing.md))

| id                         | Method and path                  | Scope            | What it does                                                            |
| -------------------------- | -------------------------------- | ---------------- | ----------------------------------------------------------------------- |
| `sharing.overview`         | `GET /sharing`                   | sharing:read     | Counts: shared notes, people, links on, guests editing.                 |
| `sharing.spaces`           | `GET /sharing/spaces`            | sharing:read     | Shared notes by metadata, never a title or content. Page with `before`. |
| `sharing.links`            | `GET /sharing/links`             | sharing:read     | Shared links, their role, state and guests.                             |
| `sharing.links.revoke` (D) | `POST /sharing/links/:id/revoke` | sharing:moderate | Revoke a link; everyone using it loses access.                          |

Some handlers also emit webhooks through `services.webhooks.emit(event, payload)` (events are listed in `EVENTS` in `src/webhooks/webhooks.ts`; payloads carry ids and metadata only).

## Auditing

The rule (from `CLAUDE.md`): every change made from the dashboard or the management API calls `AuditLog.record(actor, entry, db?)` in the same transaction as the change.

- `AuditLog` (`src/audit/audit-log.ts`) writes `audit_event` rows: `actorType` (`user`, `service`, `system`), `actorId`, `ip`, `requestId`, `action` (a dotted verb such as `account.suspend`), `targetType`, `targetId`, `before`, `after`.
- `before` and `after` pass through the same name-based redaction as the logger (`redactAudit`, built on `redact` in `src/logger.ts`), so secrets never land there. Never put content or keys in them.
- The table is append-only: a database trigger refuses updates and deletes.
- In practice, the audit call lives in the **service method** that makes the change (`ApiKeys.createKey`, `PlanAdmin`, `Settings.set`, `Accounts`, `AiProviders`, …), which receives the `actor` from the handler. A few operations record directly in the handler because no service method owns the change (`accounts.export`, `jobs.retry`). Reads are not audited, except `accounts.export`.
- Pass the transaction handle as the third argument when the change runs in one.
- The dashboard's Audit log page (`src/admin/client/pages/audit.tsx`) turns `action` into a past-tense sentence through its `VERBS` map; an action missing from `VERBS` is shown as its own words. Add a verb when you add an action.

## The dashboard client

All in `src/admin/client/`. React 19, bundled by Bun's HTML import (no Vite). Its own `tsconfig.json` adds DOM types and includes `../access.ts`; `bun run typecheck` checks it.

### Entry and gates

- `index.html` loads `styles/admin.css` and `main.tsx`; its icon is the account pages' `src/web/client/icon.svg`.
- `main.tsx` (`App`) decides what the person sees, in order: `/admin/setup` shows `SetupPage`; otherwise it calls `getMe()` and shows a loading state, `SignInPage` (signed out), "This account isn't an admin" (403), "Couldn't load the dashboard" (other errors), `StrongSignInPage` (an admin without a passkey or two-factor), or the `Shell` with the page for the path. It sets a timer to show the signed-out notice when `expiresAt` passes, and refreshes `/overview` every 60 seconds for the shell's health pill and counts.
- `route(path)` in `main.tsx` maps a path to a `PAGES` entry plus an optional object id (`/admin/people/<id>` opens that account's card); `moved()` sends old addresses to their new page first. A page the role can't open shows "Your role can't open this page"; an unknown path shows "There's nothing at this address".
- Client-side routing reuses `navigate()` and `useLocation()` from the account pages' `src/web/client/router.ts`.

### Pages

The list of pages is `PAGES` in `src/admin/access.ts`; the component for each id is chosen in `Page()` in `main.tsx`.

| Page id         | Path                   | Opens with                                 | Component file                                                                                    | What it does                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | ---------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `home`          | `/admin`               | accounts:read                              | `pages/home.tsx`                                                                                  | Masthead with a health chip per service, the inbox of what needs a person (broken, not set up), key figures, latest admin activity, sign-ups by week. `?welcome=1` after setup.                                                                                                                                                                                                                   |
| `people`        | `/admin/people`        | accounts:read                              | `pages/accounts.tsx`                                                                              | Search, filter, peek on hover, the selection tray, and the account card (profile, plan and usage, devices, sessions, organisations, audit) with every account action. `PersonCard` is the same card for other pages' stacks.                                                                                                                                                                      |
| `organizations` | `/admin/organisations` | organizations:read                         | `pages/organizations.tsx`                                                                         | Organisations with members, roles, seats and plan. A member opens as a card stacked on the organisation's.                                                                                                                                                                                                                                                                                        |
| `moderation`    | `/admin/moderation`    | sharing:read                               | `pages/sharing.tsx`                                                                               | Counts, then shared links (revoke with Two-click confirm) and shared notes, by metadata only. Nothing opens a note.                                                                                                                                                                                                                                                                               |
| `plans`         | `/admin/plans`         | plans:read                                 | `pages/plans.tsx`                                                                                 | Define plans and add-ons with features and quotas.                                                                                                                                                                                                                                                                                                                                                |
| `services`      | `/admin/services`      | settings:read                              | `pages/settings.tsx` (`page="services"`, + `providers.tsx`, `web-editor.tsx`, `remote-tasks.tsx`) | AI and transcription providers, the web editor (`WebEditorSection`: its switch acts at once and waits with a spinner while the server installs it, a note with Try again when that fails, automatic updates, Check for updates now, the installed version and last check; it polls `GET /web-editor` every second while work is in progress), sharing, and remote tasks with the runner's health. |
| `developers`    | `/admin/developers`    | service-accounts:manage or webhooks:manage | `pages/integrations.tsx`                                                                          | Service accounts and keys (shown once), webhooks with delivery log, replay and secret rotation. A delivery opens stacked on its webhook.                                                                                                                                                                                                                                                          |
| `settings`      | `/admin/settings`      | settings:read or admins:manage             | `pages/settings.tsx` (`page="settings"`, + `admins.tsx`)                                          | Branding, sign-up and sign-in, email, operator links, and Team and roles (`TeamSection`). One section at a time beside an index (`#section` in the address picks it). `SHOWN_WHEN` settings show only when they apply. Env-locked fields, write-only secrets, a sticky save bar.                                                                                                                  |
| `insights`      | `/admin/insights`      | usage:read                                 | `pages/usage.tsx`                                                                                 | AI credits and transcription by day and account for one month, with export.                                                                                                                                                                                                                                                                                                                       |
| `activity`      | `/admin/activity`      | audit:read or jobs:read                    | `pages/activity.tsx` (+ `audit.tsx`, `jobs.tsx`)                                                  | Two tabs: the audit log as sentences with before and after values (`AuditLog`), and jobs: queue depth, failed jobs with retry, schedules (`JobsView`). `#jobs` opens the jobs tab.                                                                                                                                                                                                                |
| `system`        | `/admin/system`        | settings:read                              | `pages/system.tsx`                                                                                | The deployment as a canvas (public address, this node, shared state, services, each with health); a part opens its card. A Details tab: versions, migrations, this node, the dashboard's address, what the server can and can't see, the licence.                                                                                                                                                 |

Pages that moved keep their old addresses as redirects (`MOVED_PATHS` in `src/admin/access.ts`): `/admin/accounts` → People, `/admin/sharing` → Moderation, `/admin/integrations` → Developers, `/admin/usage` → Insights, `/admin/audit` and `/admin/jobs` → Activity, `/admin/admins` → Settings › Team and roles.

Shared page pieces: `pages/common.tsx` (role-locked menu items, `FilterChip`, `FormDialog`, `KeyShownOnce`, `downloadJson`, `SectionError`) and `pages/types.ts` (TypeScript shapes of the admin API's answers, mirroring the operations; JSON dates are strings). Many action tooltips name the API equivalent ("Also available as POST /api/manage/v1/…").

### Data layer

- `api.ts`: `api.get/post/put/patch/delete(path, body?)` call `/api/admin<path>` through `request()` from `src/web/client/api.ts` (same origin, cookies only, failures become `ApiError` with a message for people). `call()` retries once after a successful step-up and sends the admin to sign-in on any 401. `connectPrompts()` wires those prompts to `App`. Also `getMe`, `hasStrongSignIn`, `withQuery`, `messageOf` (shows the server's wording for `bad_request`), setup (`setupNeeded`, `completeSetup`), confirmation (`sessionToken`, `finishConfirmation`) and strong sign-in setup (`addPasskey`, `startTwoFactor`, `confirmTwoFactor`). Sign-in calls are re-exported from the account pages' `api.ts`.
- `hooks.ts`: `useLoad(load, key)` loads data and **keeps the last good copy** when a refresh fails (so a table can say it's showing older data), `useRemembered(name, fallback, allowed)` for per-browser preferences in `localStorage` under `cilica-admin.<name>` (theme, density; never anything that matters), `useDebounced`.
- `format.ts`: numbers, bytes, hours and dates the way the design system writes them (`en-GB`, UTC dates).

Pages never call `fetch` directly; they use `api` and `useLoad`.

### Session, sign-in and identity

- `session.tsx`: `SessionContext` and `useAdmin()` give every page `me`, `access` (an `Access` for the role), `refresh()`, `signOut()` and `stepUp()`.
- `auth.tsx`: the pages outside the shell (`AuthFrame`, `SignInPage`, `StrongSignInSetup`/`StrongSignInPage`, `SetupPage`).
- `identity.tsx`: `ConfirmDialog` for destructive actions (names the action and object, lists consequences, can require typing the target, then asks for the passkey; the destructive button never starts focused) and `StepUpDialog` for the server's `step_up_required`.
- `shell.tsx`: `Shell` (the sidebar: `ServerMenu`, the server name and its health from `healthSummary`, opening the address, version, people count and Copy server address; the jump field; the role's pages, Home alone then Manage and Monitor, with Configure at the foot, and counts from the overview; and `AccountMenu`, the admin, role and session countdown, opening the theme, the keyboard shortcuts and Sign out, with a "Stay signed in" warning under 5 minutes. Beside it, the rounded content sheet with a top bar of breadcrumbs via `useCrumb`; the shortcut sheet; the page keys `⌘K`, `/`, `?` and `G` then a letter), `applyTheme` and the theme shared by the account menu and the palette.
- `palette.tsx`: `JumpPalette`, the ⌘K palette (pages, accounts, organisations, API keys, webhooks and a few actions, with scope chips and per-tab recents; design system: Command palette).

### UI components and styles

- `ui/controls.tsx`: `Button` (with an optional `shortcut` key shown as a keycap), `ConfirmButton` (two-click confirm), `IconButton`, `CopyButton`, `FieldGroup`, `TextField`, `SelectField`, `LockedField` (env-locked settings), `SecretInput`, `Switch`, `Check`, `Segmented` (`iconOnly` keeps labels as tooltips), `Tabs`, `Badge`, `RoleTag`, `PlanPill`, `Count`, `Alert`, `State` (empty, error, locked), `Skeleton`, `useDelayed`, `Meter`.
- `ui/layout.tsx`: `PageHeader`, `Panel` (one level only), `StatStrip`, `HEALTH`, `SERVICE_NAMES`, `healthSummary` (the worst state among the services, in words), `Ridges`, `DrawerSection`, `KeyValues`, `Code`.
- `ui/table.tsx`: `DataTable` (a real `<table>` with a roving tab stop and keyboard row navigation, column priorities that step back as the panel narrows, `peek` on hover, `pending` rows that shimmer) and `TableFooter`.
- `ui/tray.tsx`: `SelectionTray`, the floating tray of checked rows with their bulk actions.
- `ui/shortcuts.tsx`: `useShortcut` (a key that presses something while it's on screen) and `Keycap`.
- `ui/overlays.tsx`: `Dialog` (native `<dialog>`), `Menu` (items can `confirmLabel` to confirm in place; `head` puts a title, details or a control above the items; it opens below or above its trigger and grows from that corner), `ToastProvider`/`useToast`, `Drawer` (the floating card) and `CardStack`, and `Presence`, which keeps an overlay on screen while its `-out` animation plays (wrap anything shown conditionally: `<Presence>{dialog}</Presence>`). `useDeparting` does the same for a list of overlays (toasts, a stack's cards).
- `ui/charts.tsx`: `ColumnChart` (readable as a table).
- `ui/icons.tsx`: the Lucide icons the dashboard uses, inline; `Icon` and the `Mark`.
- `styles/admin.css`: every style. Components only set class names. `styles/tokens.css`: the design tokens as CSS variables, light base, dark via system or `data-theme` on `<html>`. `styles/fonts.css`: Inter and Geist Mono, served from this origin.

## The design system

The dashboard's look, behaviour and copy are defined by `docs/admin-design-system/` (`README.md`, `tokens.json`, `preview.html`). `CLAUDE.md` makes it binding: **any dashboard UI must follow this design system**. Read its README before touching `src/admin/client/`. Key rules it sets, to know where to look (the README is the source, not this list):

- Pages a role can't open are hidden; actions it can't take are shown locked with the role that can.
- Routine destructive actions use Two-click confirm (`ConfirmButton`, or a menu item's `confirmLabel`); permanent deletes use `ConfirmDialog`.
- Panels are one level deep, never nested; graphite is the only accent; status never relies on colour alone.
- Permanent deletes name their consequences, ask for the target to be typed, and ask for identity (Confirm with identity). Routine actions are one click.
- Stored secrets are write-only (no Reveal for saved values); generated secrets are shown once.
- Where content would appear, the dashboard says it's sealed rather than leaving a blank.
- Voice: sentence case, plain verbs, past-tense audit sentences, errors say what went wrong and what to do.
- Every action shown has an API equivalent and an audit entry.

**Tokens.** `styles/tokens.css` must carry every colour in `docs/admin-design-system/tokens.json`, light and dark; `test/admin.test.ts` ("design tokens") fails if they drift. Change `tokens.json` and `tokens.css` together.

## Data

| Table                             | Schema file                | What matters                                                                                                                                                                                                                |
| --------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `service_account`                 | `src/db/schema/manage.ts`  | `name`, `description`, `createdBy`, `disabledAt` (disabled accounts' keys are refused).                                                                                                                                     |
| `api_key`                         | `src/db/schema/manage.ts`  | `prefix` (unique, public), `secretHash` (SHA-256), `scopes` (text[]), `allowedIps` (CIDR text[]; empty is anywhere), `requireSignature`, `signingSecret` (sealed with `SecretBox`), `expiresAt`, `lastUsedAt`, `revokedAt`. |
| `idempotency_record`              | `src/db/schema/manage.ts`  | Primary key `(actor, key)`; `requestHash`, `status`, `response`. Kept 24 hours.                                                                                                                                             |
| `audit_event`                     | `src/db/schema/system.ts`  | Append-only (trigger). Indexed by `at`, by target and by actor.                                                                                                                                                             |
| `user.role`                       | Better Auth's `user` table | `user` or an admin role.                                                                                                                                                                                                    |
| `server_setting` key `setup.code` | `src/db/schema/system.ts`  | Hash and expiry of the first-run setup code.                                                                                                                                                                                |

Other tables the operations read and change (plans, entitlements, organisations, webhooks, shares, tasks) are described in their own area docs.

## Security and privacy invariants

- **No content or keys.** The server can't read notes, and nothing here may expose anything that could hold plaintext content or keys: not an operation response, not an audit entry, not a log line. Account details list devices without keys and sessions without tokens. Sharing operations show metadata only, and nothing can open a shared note or return a link's key.
- **Secrets shown once.** API key secrets and signing secrets, and webhook signing secrets, appear only in the create or rotate response. Lists show whether a provider key is set, never the key. Only SHA-256 of key secrets is stored.
- **Same answer for every bad key.** Don't make `ApiKeys.verify` reveal which check failed.
- **Never trust headers for the admin port.** `adminExposure` uses the listener's port; don't switch it to `Host` or `X-Forwarded-*`.
- **Scope checks stay on the server.** The dashboard's hiding is a convenience; `mount()` is the enforcement.
- **Audit every change**, with the real `actor`, in the same transaction.
- **No handing out more than you hold.** `apiKeys.create` refuses scopes the caller doesn't hold, and the dashboard only offers those. Giving an admin role (`accounts.create` with a `role`, `admins.setRole`) and changing email settings (`settings.update` on `email.*`, which carry password resets) need admins:manage, and so does changing an admin's account (`accounts.update`, `suspend`, `restore`, `signOut`, `resetTwoFactor`, `delete`; handlers get the caller's `scopes` for this). The dashboard locks those actions on admins' rows for roles without it.
- **Last owner.** `admins.setRole` and `accounts.delete` refuse to leave the server without an owner, and `accounts.delete` refuses to leave an organisation without one.
- **Logs.** Use `Logger` with structured fields; never log API keys, signing secrets, setup codes or request bodies of these routes.
- **CSP.** The dashboard document keeps `PAGE_CSP`. Don't add inline scripts or styles, third-party fonts or CDNs.

## Settings and environment

| Name                                                | Effect                                                                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `CILICA_ADMIN_ENABLED` (default `true`)             | `false` removes `/admin` and `/api/admin`. The management API stays.                                                        |
| `CILICA_ADMIN_PORT`                                 | Serve the dashboard only on this port (bound on `CILICA_HOST`). Must differ from `CILICA_PORT`.                             |
| `CILICA_ADMIN_URL`                                  | The address admins open when the dashboard has its own port. Same host or a subdomain of `CILICA_PUBLIC_URL`, for passkeys. |
| `CILICA_PUBLIC_URL`                                 | Public origin; the OpenAPI document's `servers` URL and an allowed origin for dashboard writes.                             |
| `CILICA_TRUSTED_PROXIES`, `CILICA_CLIENT_IP_HEADER` | How the client address is read, which API key allowlists and the audit log use.                                             |
| `server.name` setting                               | Shown in the dashboard's sidebar and server menu (`/me`).                                                                   |

Entitlements don't gate the dashboard or the management API; roles and scopes do.

## Tests

| File                  | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/manage.test.ts` | API keys (same 401 for bad keys, scopes, revocation, address allowlists, request signing); operations (billing flow: create account and grant plan; idempotency replay; destructive needs `Idempotency-Key`; the OpenAPI document lists every operation with its scope); the admin door (non-admins and weak sign-in refused, roles limit actions, destructive needs a fresh sign-in); settings:write alone can't change `email.*`; webhook signing; first-run setup.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `test/admin.test.ts`  | Dashboard pages (CSP, no caching, no framing, no inline code, assets under `/admin`, no other origins); `CILICA_ADMIN_ENABLED=false`; `CILICA_ADMIN_PORT`; admin origin trusted for sign-in; `GET /api/v1/home` gives admins the dashboard's address and no one else; `/me` before strong sign-in; a password-only session of an account with two-factor must step up; a real two-factor sign-in opens the dashboard; turning two-factor on doesn't strengthen the session; enrolment from a weak session; the record can't be set through `/update-session`; only owners change email settings; expired sign-in; cross-origin writes refused; overview, system, usage, queues; account details without tokens or keys; reset two-factor destructive and audited; audit names; support is read-only; pages follow role scopes; locked actions name the least powerful role; tokens.css matches tokens.json; UUIDv7 bounds. |

Both use `createTestServer()` from `test/harness.ts` against a real Postgres (`cilica_test`). Admin tests sign in with `/api/auth/sign-in/email` and mark the sign-in strong with `markTwoFactorSignIn` (`test/support/two-factor.ts`: two-factor on for the account, `sign_in_method = 'two-factor'` on its sessions); `enableTwoFactor` and `totp` there do it for real. Step-up is tested by moving `session.signed_in_at` back 10 minutes. API tests make a key with `services.apiKeys.createKey(…, SYSTEM)`. Run one file with `bun test test/manage.test.ts`.

## Making changes

### Add an operation, end to end

1. **Pick or add a scope.** Reuse one from `SCOPES` if it fits. A new scope goes in `SCOPES` (`src/manage/scopes.ts`) and, deliberately, in `ROLE_SCOPES` for each role that should have it. A `:read` scope is given to `support` automatically. `owner` gets everything automatically.
2. **Put the logic in a service**, not in the handler, and make the service method take `actor: Actor` and call `this.audit.record(actor, { action, targetType, targetId, before?, after? }, tx)` inside the same transaction as the change. Use a dotted verb (`thing.verb`). Throw `HttpError`s with messages written for people.
3. **Define the operation** with `operation({ … })` in the right `src/manage/operations/*.ts` file (or a new file added to `OPERATIONS` in `operations/index.ts`). Give it a stable `id`, `method`, `path`, a one-sentence `summary`, its `scope`, zod `params`/`query`/`body`, `status` if it creates (201) or schedules (202), and `destructive: true` if it deletes, revokes, rotates a secret, or can't be undone. Add a `response` schema if you want it described in the OpenAPI document. The handler passes `actor` through. Emit a webhook if subscribers should hear about it (and add the event to `EVENTS`).
4. **OpenAPI** needs no extra work: `openApi()` reads `OPERATIONS`. Check `GET /api/manage/v1/openapi.json` shows it.
5. **Dashboard.** Add the answer's shape to `src/admin/client/pages/types.ts`. Call it from the page with `api.post(...)`/`useLoad(...)`. Wrap the action in `useLockedItem()` (or check `access.can(scope)`) so roles without the scope see it locked. Use `ConfirmButton` (or a menu item's `confirmLabel`) for routine destructive actions and `ConfirmDialog` for permanent ones. Add the past-tense verb for the new audit action to `VERBS` in `pages/audit.tsx`. Follow the design system for every visual and copy decision.
6. **Tests.** In `test/manage.test.ts`: the API key door (scope enforced, idempotency if destructive). In `test/admin.test.ts`: the admin door (role allowed and refused, step-up if destructive), and that the audit entry is written (`services.audit.list({ targetType, targetId })`). If the operation touches anything sensitive, assert it never reaches the response, audit entry or logs.
7. Run `bun run typecheck` and `bun test test/manage.test.ts test/admin.test.ts`.

### Add a dashboard page

1. Add the id to `PageId` and an entry to `PAGES` in `src/admin/access.ts` (path below `/admin`, title, sidebar `group`, the scopes that open it). Order in the array is the sidebar order; follow the design system's Navigation table.
2. Write `src/admin/client/pages/<name>.tsx`: `PageHeader`, `Panel`s, `DataTable`, `Drawer` (inside a `workspace` element, so it floats as a card) and `CardStack` for drill-downs, each mounted inside a `Presence` so it slides out when it closes, as the design system describes; data through `useLoad` and `api`; `useCrumb` for an open object's name.
3. Add the case to `Page()` in `main.tsx`, and an icon for it in `PAGE_ICONS` in `shell.tsx` (and `ui/icons.tsx` if it's a new Lucide icon, drawn inline).
4. Styles go in `styles/admin.css` using the tokens; components only set class names.
5. Extend the "pages follow the role's scopes" test in `test/admin.test.ts` if role visibility changes.

### Add a UI component

Check `docs/admin-design-system/README.md` (Components) and `preview.html` first: the component is probably specified there. Put it in the matching `ui/*.tsx` file with a doc comment naming the design system section, keep raw values out of TSX (class names only), and add its CSS to `admin.css` using `tokens.css` variables. No new colour tokens without changing `tokens.json` too (the test checks).

### Gotchas

- `src/admin/access.ts` and `src/manage/scopes.ts` are imported by browser code. Don't import server-only modules there.
- An operation registered in `OPERATIONS` is served on **both** doors. There's no dashboard-only or API-only operation; if you need something only the dashboard uses (like `/me`), add it to `adminRoutes()` directly and think hard about whether it should be an operation instead.
- The 12-hour limit and the 5-minute step-up window count from the session's sign-in (`signed_in_at`), not its last use.
- Operations are registered in `OPERATIONS` order, and Hono matches routes in registration order. When a new literal path could also match an existing `:param` path with the same method, check which one wins.
- Organisation pages use the British spelling in the dashboard path (`/admin/organisations`) while the API and scopes use `organizations`.
- Handlers get `services` (the whole `Services` object); use the reader (`services.db.reader`) for heavy reads, as `ServerInsights` does.
