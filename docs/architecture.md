# Architecture

This is the map of the Cilica server: what it is, how a process starts, how the pieces are wired, and where each kind of code lives. Read it first, then the area doc for whatever you are changing:

| Area                                                                                 | Doc                                                  |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Sign-in, accounts, organisations, sign-up policy, first-run setup                    | [auth-and-accounts.md](auth-and-accounts.md)         |
| Keys, devices, spaces, sync, blobs, realtime, sharing, links, passkey unlock, relays | [sync-keys-and-sharing.md](sync-keys-and-sharing.md) |
| AI gateway, transcription, metering, remote tasks, the task runner, webhooks         | [gateways-and-tasks.md](gateways-and-tasks.md)       |
| Admin dashboard, management API, API keys, plans admin                               | [admin-and-management.md](admin-and-management.md)   |
| Account pages, the web editor at `/app`, `/unlock`, `/shared`                        | [web-pages.md](web-pages.md)                         |
| Cross-cutting recipes (routes, tables, settings, jobs, errors, releases)             | [making-changes.md](making-changes.md)               |
| How tests run and how to write one                                                   | [testing.md](testing.md)                             |

Outside this repo, in the app repo (`../client`): the plan that decides the shape of every system (`docs/proposals/server-plan.md`, cited in code as "plan §N"), the encryption format (`docs/sync/crypto.md`, cited as "crypto.md §N"), and the client API contract (`docs/sync/server-api.md`).

## What the server is

The sync server for Cilica, a local-first notes app. It stores and relays end-to-end encrypted data for people's devices and adds features that need a server: sync and backup, sharing and live collaboration, an AI gateway and cloud transcription relay, remote scheduled tasks, a built-in admin dashboard and a management API.

Four facts shape everything:

- **It never decrypts content.** Notes, records, files, snapshots, presence and keys arrive as ciphertext or as public keys and signatures. The server checks plaintext envelope headers (`src/crypto/envelope.ts`) and Ed25519 signatures (`src/crypto/signatures.ts`) so a stolen session can't add a device or hand out a key, but it can't open anything. The only secrets it can open are its own (provider keys, SMTP credentials, webhook secrets), sealed with `SecretBox`.
- **One build for every scale.** Cilica Cloud and self-hosters run the exact same binary. Anything that needs state shared across nodes goes through an adapter with a single-node implementation (`LocalHub`/`ValkeyHub`, `LocalLimiter`/`ValkeyLimiter`), so a self-hoster needs only Postgres.
- **Nothing Cilica-only lives here.** Payments are in a separate billing service that sets entitlements through the management API (`/api/manage/v1`). Plans are data in the database, never rules in code.
- **Bun first.** `Bun.serve`, `Bun.sql`, `Bun.redis` (`RedisClient`), `Bun.s3` (`S3Client`), `Bun.cron`, `Bun.CryptoHasher`, Web Crypto and `bun test` are used instead of packages. The few dependencies (`package.json`) are Hono (routing), Drizzle (schema and queries), Better Auth (+ passkey plugin), zod, protobuf-es, nodemailer, React for the two browser apps, fonts and `uqr`.

## The `cilica-server` command

`src/main.ts` is the entry point. The compiled binary (`dist/cilica-server`) and `bun src/main.ts` take the same commands:

| Command                    | What it does                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `serve` (default)          | Builds `Services`, optionally migrates, then runs the roles in `CILICA_ROLES` until SIGTERM/SIGINT.                                                          |
| `migrate`                  | Applies migrations and exits (Cilica Cloud runs this as a deploy step).                                                                                      |
| `keygen`                   | Prints 32 random bytes, base64: a new `CILICA_MASTER_KEY`.                                                                                                   |
| `healthcheck`              | Exits 0 if `http://127.0.0.1:$CILICA_PORT/healthz` answers within 3 s (for the distroless container, which has no curl).                                     |
| `setup-code`               | Prints a fresh first-run setup code while the server has no owner (`Setup.issueCode(true)` in `src/account/setup.ts`).                                       |
| `reset-two-factor <email>` | Turns off two-factor for one account (`Accounts.resetTwoFactor`, audited as the system), for an admin locked out, for example after the master key was lost. |

A `ConfigError` exits with code 78 and a readable list of problems; an unknown command exits 2.

### Roles

`CILICA_ROLES` is a comma list of `api`, `realtime`, `worker`, `tasks`, or `all` (the default, which expands to all four in `Config`). One process can run any mix; Cilica Cloud can split them across nodes.

| Role       | What `serve` starts                                                                                                                                                                                                                                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api`      | `HttpApp` (all HTTP routes) on `CILICA_HOST:CILICA_PORT`, plus a second listener on `CILICA_ADMIN_PORT` for the dashboard when set.                                                                                                                                                                                          |
| `realtime` | WebSocket upgrades on the same listener, through `SocketRouter` (`src/http/sockets.ts`): `/api/v1/realtime` and `/api/v1/transcribe/stream`. A realtime-only node answers only `/healthz` over plain HTTP.                                                                                                                   |
| `worker`   | Registers job handlers: email delivery (`EmailOutbox.registerWorker`), housekeeping (`Housekeeping.register`), webhook delivery (`Webhooks.registerWorker`), installing and updating the web editor (`WebEditorUpdates.registerWorker`) and account deletion (`AccountPurge.registerWorker`, which emits `account.deleted`). |
| `tasks`    | `TaskRunnerWorker` (`src/tasks/task-runner-worker.ts`): dispatches due remote task runs and runs each in a `cilica-task-runner` process; keeps a heartbeat row in `runner_node`.                                                                                                                                             |

The job queue's pollers start (`JobQueue.start`) on nodes with `worker` or `tasks`. Any node can enqueue.

Start-up order in `serve`: `Services.create` → log `config.describe()` → `db.migrate` if `CILICA_MIGRATE_ON_START` (default true) → listeners → a setup-code warning in the log if there is no owner yet → worker and task registrations → `queue.start()`.

Shutdown (`shutdown` in `main.ts`): run every stopper in parallel (drain sockets with a `GoingAway` frame so clients reconnect elsewhere, then `app.stop()` to close development's live reload streams, which would otherwise keep `server.stop()` waiting forever, then `server.stop()`; stop the admin listener; `runner.stop()`; `queue.stop()`, which waits up to 30 s for running jobs), then `services.close()` (Valkey connections first, then the database pools). Under `bun --hot` (`bun run dev`), a reload runs `main.ts` again; `serve` first stops the server the previous run left (kept on `globalThis.cilicaServer`) the same way, without exiting, so reloads don't pile up database pools, workers or signal handlers.

## Services: how everything is wired

`Services` (`src/services.ts`) builds every long-lived object once per process and hands the same set to every role. The `ServiceParts` interface lists them by name; route modules take `services: Services` and pick what they need. Construction order follows dependencies, and nothing in `create` starts background work.

Order and notable wiring in `Services.create`:

1. `Logger`, with an email-fingerprint key derived from the master key (`deriveKey(masterKey, "log-fingerprint")`).
2. `Database.open`, `SecretBox.create(masterKey, previousMasterKey)`, `AuditLog`, `Settings`.
3. `JobQueue` (on the primary's raw `Bun.sql` client), `Mailer`, `EmailOutbox`, `EmailTemplates`.
4. `Limiter`: `ValkeyLimiter` when `VALKEY_URL` is set, else `LocalLimiter`.
5. `Hub` (`ValkeyHub` or `LocalHub`), so sessions that end can close their sockets from the start. `PasskeyUnlock`, then Better Auth (`createAuth` in `src/auth/auth.ts`), with `AuthRateLimitStore` over the limiter only when clustered and `onSessionEnded` sending `{ sessionId }` revocations through the hub.
6. `Capabilities`, `Entitlements`, `Accounts`, `Keys`, the blob store, then the web editor: `WebEditorFiles` (a folder, or the release installed in blob storage), `WebEditorAccess` and `WebEditorUpdates` (which hooks `Settings.onChange` so turning the editor on queues its install in the same transaction), then `Sync`, `LinkAccess`, `KeyRelays`.
7. `Realtime` (over the hub, with `Keys` to check a socket's session on every frame).
8. `ApiKeys`, `Webhooks`, `PlanAdmin`, `Organizations`.
9. `Sharing`, `Moderation`; realtime gets sharing's presence policy, the web editor learns that people with shared access may open it. Then `AccountPurge` and `KeyReset`, which take a person out of shared spaces through sharing.
10. AI and transcription: one `CircuitBreaker` and one `UpstreamPolicy` shared by `AiGateway` and `TranscriptionRelay`, `Metering`, `AiProviders`, `TranscriptionProviders`.
11. Remote tasks: `RunnerBinary.locate`, `RunnerKeys`, `JobTokens`, `RemoteTasks`.

Cross-service hooks set here, which you should know about before changing either side:

- `planAdmin.onChange`: when entitlements change, each affected user's web editor cache is dropped (`webEditor.forget`), their devices get an `EntitlementsChanged` frame (`realtime.entitlementsChanged`), and an `entitlement.changed` webhook is emitted.
- `capabilities.register(feature, probe)`: each feature module registers a probe that says whether it is available right now. Registered: `webEditor`, `passkeyUnlock`, `sharing`, `linkSharing`, `collaboration`, `ai`, `transcription`, `remoteTasks`.

`Services.close()` closes the hub, the limiter and the database, in that order.

## Configuration

Two layers:

- **Start-up configuration** (`Config`, `src/config.ts`): environment variables needed before the database is reachable. Parsed once with zod (`EnvSchema`); every problem is collected into one `ConfigError`. `Config.describe()` is the log-safe summary (never secrets).
- **Runtime settings** (`Settings`, `src/settings/settings.ts`, catalogue in `src/settings/catalog.ts`): stored in `server_setting`, managed from the dashboard or management API, each optionally fixed by its own environment variable. See [Settings](#settings) below.

### Start-up environment variables

| Group          | Variable                                                                            | Default                         | Notes                                                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process        | `NODE_ENV`                                                                          | `production`                    | `development`, `test` or `production`. Anything but production is `isDevelopment` (verbose page rebuilds); live reload runs only in `development`.            |
|                | `CILICA_ROLES`                                                                      | `all`                           | See Roles.                                                                                                                                                    |
|                | `CILICA_LOG_LEVEL`                                                                  | `info`                          | `debug`, `info`, `warn`, `error`.                                                                                                                             |
| Addresses      | `CILICA_PUBLIC_URL`                                                                 | required                        | Must be `https:` in production. Used for links, cookies, origins, disk blob links.                                                                            |
|                | `CILICA_PORT`                                                                       | `8080`                          |                                                                                                                                                               |
|                | `CILICA_HOST`                                                                       | `0.0.0.0`                       | Also the bind address of the admin port.                                                                                                                      |
|                | `CILICA_TRUSTED_PROXIES`                                                            | `0`                             | `false`, `true` (one) or a count 0–10. See Client address.                                                                                                    |
|                | `CILICA_CLIENT_IP_HEADER`                                                           | unset                           | A header the proxy sets to the client address itself (`cf-connecting-ip`).                                                                                    |
| Dashboard      | `CILICA_ADMIN_ENABLED`                                                              | `true`                          | `false` removes `/admin` and `/api/admin`.                                                                                                                    |
|                | `CILICA_ADMIN_PORT`                                                                 | unset                           | Serves the dashboard on its own port and removes it from the public one. Must differ from `CILICA_PORT`.                                                      |
|                | `CILICA_ADMIN_URL`                                                                  | public host on the admin port   | What admins open; must be the public host or a subdomain of it so passkeys work (`Config.load` refuses anything else).                                        |
| Secrets        | `CILICA_MASTER_KEY`                                                                 | required                        | 32 bytes base64 (`keygen`). Root of every server-side key.                                                                                                    |
|                | `CILICA_MASTER_KEY_PREVIOUS`                                                        | unset                           | The old key during a rotation.                                                                                                                                |
| Database       | `DATABASE_URL`                                                                      | required                        | Primary.                                                                                                                                                      |
|                | `DATABASE_REPLICA_URL`                                                              | unset                           | Read replica for `db.reader`.                                                                                                                                 |
|                | `DATABASE_POOL_SIZE`                                                                | `20`                            | Per pool (1–500).                                                                                                                                             |
|                | `CILICA_MIGRATE_ON_START`                                                           | `true`                          |                                                                                                                                                               |
| Cluster        | `VALKEY_URL`                                                                        | unset                           | Turns on `ValkeyHub`, `ValkeyLimiter` and the shared Better Auth limit store (`Config.isClustered`).                                                          |
| Storage        | `CILICA_STORAGE`                                                                    | `disk`                          | `disk` or `s3`.                                                                                                                                               |
|                | `CILICA_STORAGE_DIR`                                                                | `./data/blobs`                  | Disk store root (`/data/blobs` in the Docker image).                                                                                                          |
|                | `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | unset                           | `S3_BUCKET` is required when storage is `s3`.                                                                                                                 |
| Outbound calls | `CILICA_WEBHOOKS_ALLOW_PRIVATE`                                                     | `false`                         | Let webhook URLs point at private addresses.                                                                                                                  |
|                | `CILICA_PROVIDERS_ALLOW_PRIVATE`                                                    | `true`                          | Let AI and transcription providers be on private hosts (a local Ollama).                                                                                      |
| Web editor     | `CILICA_WEB_EDITOR_DIR`                                                             | unset                           | A folder holding the app's `dist-web` build, served instead of the release the server installs from GitHub (development, or no GitHub access).                |
|                | `CILICA_WEB_EDITOR_RELEASES_URL`                                                    | `https://api.github.com`        | Where the server finds the web editor's releases: a mirror, or `scripts/fake-web-editor-release.ts` when testing. Downloads follow the API's asset addresses. |
| Remote tasks   | `CILICA_TASK_RUNNER`                                                                | next to the server binary       | Path to `cilica-task-runner`.                                                                                                                                 |
|                | `CILICA_RUNNER_API_URL`                                                             | `http://127.0.0.1:$CILICA_PORT` | Where runner processes reach the API (`Config.runnerApiUrl`). Required when `tasks` runs without `api`.                                                       |

The binary doesn't embed the web editor (`CILICA_WEB_EDITOR_BUILD` is no longer read; `scripts/build.ts` says so if it's set). Tests only: `TEST_DATABASE_URL`, `TEST_VALKEY_URL` (see [testing.md](testing.md)). `.env.example` is the development template; Bun loads `.env` itself.

### Settings

`SETTINGS` in `src/settings/catalog.ts` defines every runtime setting: zod schema, default, `secret` flag, optional `env` override and a description. `Settings.get` reads environment first, then a per-node cache (5 s, `CACHE_MS`), then the database, then the default; so a change on one node reaches the others within 5 s without a message bus. `Settings.set` refuses environment-locked keys, validates, seals secrets (context `setting:<key>`), and writes plus audits (`setting.update`) in one transaction. Listeners added with `Settings.onChange` run inside that transaction (turning the web editor on queues its install this way), and `get(key, { fresh: true })` skips the node's cache for work that must see a change another node just made.

| Key                                                                                                          | Env override                                                                                                                | Default                                          |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `server.name`                                                                                                | `CILICA_SERVER_NAME`                                                                                                        | `Cilica`                                         |
| `signup.policy`                                                                                              | `CILICA_SIGNUP_POLICY`                                                                                                      | `invite` (`open`, `invite`, `domains`, `closed`) |
| `signup.allowedDomains`                                                                                      | `CILICA_SIGNUP_DOMAINS`                                                                                                     | `[]`                                             |
| `auth.password`                                                                                              | none                                                                                                                        | `true`                                           |
| `auth.passwordMinLength`, `auth.passwordCharacterTypes`, `auth.passwordBlockCommon`, `auth.passwordAttempts` | `CILICA_PASSWORD_MIN_LENGTH`, `CILICA_PASSWORD_CHARACTER_TYPES`, `CILICA_PASSWORD_BLOCK_COMMON`, `CILICA_PASSWORD_ATTEMPTS` | `12`, `1`, `true`, `10` (per 15 minutes)         |
| `email.transport`                                                                                            | `CILICA_EMAIL_TRANSPORT`                                                                                                    | `log` (`smtp`, `resend`, `postmark`)             |
| `email.from`                                                                                                 | `CILICA_EMAIL_FROM`                                                                                                         | `""`                                             |
| `email.smtpUrl` (secret)                                                                                     | `SMTP_URL`                                                                                                                  | `""`                                             |
| `email.apiKey` (secret)                                                                                      | `CILICA_EMAIL_API_KEY`                                                                                                      | `""`                                             |
| `webEditor.enabled` (turning it on installs it)                                                              | `CILICA_WEB_EDITOR`                                                                                                         | `false`                                          |
| `webEditor.autoUpdate`                                                                                       | `CILICA_WEB_EDITOR_AUTO_UPDATE`                                                                                             | `true`                                           |
| `sharing.enabled`, `sharing.links`, `sharing.collaboration`                                                  | `CILICA_SHARING`, `CILICA_SHARING_LINKS`, `CILICA_COLLABORATION`                                                            | `true`                                           |
| `sharing.inviteDays`                                                                                         | `CILICA_INVITE_DAYS`                                                                                                        | `14`                                             |
| `links.upgrade`, `links.billing`, `links.privacy`, `links.support`                                           | `CILICA_LINK_UPGRADE`, `_BILLING`, `_PRIVACY`, `_SUPPORT`                                                                   | `""`                                             |
| `remoteTasks.enabled`                                                                                        | `CILICA_REMOTE_TASKS`                                                                                                       | `true`                                           |
| `remoteTasks.concurrency`                                                                                    | `CILICA_REMOTE_TASKS_CONCURRENCY`                                                                                           | `2`                                              |
| `remoteTasks.maxRunMinutes`                                                                                  | none                                                                                                                        | `10`                                             |

Environment overrides are parsed with the setting's schema (JSON for non-strings) and are not part of `Config`.

## The HTTP layer

### Listener and sockets

`Bun.serve` in `main.ts` takes every request on the public port (`maxRequestBodySize` 512 MiB). Its `fetch` first asks `SocketRouter.upgrade`; a path that isn't a socket path returns `null` and the request goes to `HttpApp.hono.fetch`. `SocketRouter` picks realtime or transcription by path on upgrade and by `ws.data.kind` afterwards; it also attaches the listener to realtime (which publishes through it) and drains both on shutdown.

### `HttpApp` (`src/http/app.ts`)

Builds the Hono app. Global middleware, in order:

1. `requestId()` (Hono): takes a client's `X-Request-Id` if it is short and plain, otherwise a random UUID; echoed in the response and in every error body.
2. `secureHeaders`: CSP `default-src 'none'; frame-ancestors 'none'`, HSTS when the public URL is https, `Referrer-Policy: no-referrer`, CORP same-origin, no camera/mic/geolocation. `overwrite: false`, so pages that set their own CSP (account pages, dashboard, web editor) keep it.
3. A 1 MiB body limit (`DEFAULT_BODY_LIMIT`) everywhere except `/api/v1/sync/`, `/blob-data/`, `/api/v1/ai/`, `/api/v1/transcribe/`, which set their own. Over the limit is a 413 `too_large`.
4. `adminExposure(config)` (`src/admin/pages.ts`): the dashboard answers only on its own port when it has one.
5. `sameOriginWrites(config)` (`src/http/origin.ts`): CSRF guard. A non-GET/HEAD/OPTIONS request to `/api/v1/*` that carries a cookie and no `Authorization` header is refused (403) if its `Origin` isn't the public or admin origin, or `Sec-Fetch-Site` is `cross-site`. Bearer-token requests (the desktop app) pass.

Then routes, in this order (order matters; see below):

| Path                                                                                  | Mounted from                                                                                                                           |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                                                                        | liveness, touches nothing                                                                                                              |
| `GET /readyz`                                                                         | `db.ping()`; 503 when the primary doesn't answer                                                                                       |
| `/__dev/reload.js`, `/__dev/reload`                                                   | `DevReload` (development only)                                                                                                         |
| `GET /.well-known/cilica`                                                             | `Capabilities.document()`, cached 60 s                                                                                                 |
| `GET, POST /api/auth/*`                                                               | Better Auth's handler, with `x-cilica-client-ip` set to the resolved client address and `X-Retry-After` copied to `Retry-After` on 429 |
| `/api/v1`                                                                             | `aiRoutes` (its middleware is scoped to `/ai/*`; accepts `x-api-key` and job tokens)                                                   |
| `/api/v1/runner`                                                                      | `runnerRoutes` (job tokens only)                                                                                                       |
| `/api/v1/links`, `/api/v1/sync`, `/api/v1/realtime`, `/api/v1/shares`                 | link routes, sync, realtime tickets, shares (accept a link session as well as a device)                                                |
| `/api/v1`                                                                             | `taskRoutes`, `accountRoutes` (`/me`), `keyRoutes`                                                                                     |
| `/blob-data`                                                                          | `diskBlobRoutes`, only with `DiskBlobStore`                                                                                            |
| `/api/v1/transcribe`                                                                  | `transcriptionRoutes`                                                                                                                  |
| `/api/setup`                                                                          | first-run owner setup (`Setup.routes`)                                                                                                 |
| `/api/manage/v1`                                                                      | `ManagementRouter.apiKeyRoutes()` (always on the public port)                                                                          |
| `/api/admin`, `/admin/*`                                                              | `ManagementRouter.adminRoutes()` and `AdminPages`, only when `config.adminOrigin` is set                                               |
| `/app`, `/app/*`, `/unlock`, `/start-over`, `/shared/:link`, `GET /api/v1/web-editor` | `WebEditor`                                                                                                                            |
| everything else                                                                       | `WebPages` (account pages; `/` redirects by session through `Home`, which also serves `GET /api/v1/home`)                              |

**Why order matters.** `accountRoutes` and `keyRoutes` call `routes.use(requireSession(...))` with no path, which mounted at `/api/v1` becomes middleware for every `/api/v1/*` path matched after it. A route that must work without an account session (link sessions, job tokens, `x-api-key`) has to be mounted before them. A consequence: an unknown `/api/v1/...` path without a session gets 401, not 404.

`HttpApp.mount(path, routes)` exists for adding a module, but every current module is mounted in the constructor.

### Errors (`src/http/errors.ts`)

Throw `HttpError(status, code, message, headers?)` or a helper: `badRequest`, `unauthorized` ("Sign in to continue."), `forbidden`, `notFound` ("That doesn't exist, or you don't have access to it."), `conflict`, `tooManyRequests(seconds, message?)` (adds `retry-after`). `app.onError` turns an `HttpError` into `{ error: { code, message, requestId } }` with its status and headers. Anything else is logged as `unhandled request error` (request id, path, error name and message) and answered with a generic 500 `internal` message; the error itself is never echoed. `notFound` answers 404 `not_found` in the same shape. Codes are stable machine strings; messages are for people.

### Sessions and devices (`src/http/session.ts`, `src/keys/routes.ts`, `src/sharing/actor.ts`)

- `requireSession(auth)`: Better Auth's `getSession` on the request's bearer token or cookie (suspended accounts are refused). Sets `user` and `sessionId`.
- `requireDevice(services)`: the `X-Cilica-Device` header must name a registered device of this account bound to this session (`Keys.deviceForSession`). A `web` platform device additionally needs the web editor open to the person (`WebEditorAccess.require`). Sets `deviceId`, and for a browser `webScope` (`full` or `shared`). `requirePersonal` goes after it on routes that reach the personal space and refuses `shared` scope.
- `requireActor(services)`: either a link session (`Authorization: Bearer cilica-link.…`, checked by `LinkAccess`) or session + device. Sets `actor: SyncActor`.
- The AI gateway and runner routes have their own middleware for `x-api-key` and job tokens (see [gateways-and-tasks.md](gateways-and-tasks.md)).

JSON bodies are validated with zod through `parse(schema, request)` (exported from `src/keys/routes.ts`), which throws a 400 naming the first bad field.

### Client address (`src/http/client-ip.ts`)

`ClientAddress.fromConfig(config).of(c)` is the one way to get a client's IP, used for rate limits, API key address allowlists, the audit log and (through the `x-cilica-client-ip` header, which the server always overwrites) Better Auth's sign-in limits. Precedence: `CILICA_CLIENT_IP_HEADER` if it holds an IP; else with `CILICA_TRUSTED_PROXIES = n` the entry `n` places from the end of `X-Forwarded-For`; else the socket address (`getConnInfo`). In tests that call `app.hono.fetch` directly there is no socket, so the address is `undefined`.

### Dev reload (`src/http/dev-reload.ts`)

Only when `NODE_ENV=development`. `DevReload.start` watches `src/web/client`, `src/admin/client` and, with `CILICA_WEB_EDITOR_DIR`, that folder (only `index.html` counts, since Vite writes it last). Pages get `<script src="/__dev/reload.js">` injected (`inject`); the script listens on a server-sent event stream at `/__dev/reload` and reloads on a `reload` event (after 150 ms of quiet) or after reconnecting. A missing folder is retried every 2 s. A global keeps one instance across `bun --hot` reloads.

## Database

### `Database` (`src/db/database.ts`)

Owns `Bun.sql` pools wrapped by Drizzle (`drizzle-orm/bun-sql`, `casing: "snake_case"`):

- `db.primary`: writes and reads that must be current.
- `db.reader`: the replica when `DATABASE_REPLICA_URL` is set, else the primary. Use it only for reads that may be slightly stale (capabilities, plan definitions, entitlements, usage displays, the audit list).
- `db.sql`: the raw primary client, for the job queue and the few raw queries.

Pool settings: `max` = `DATABASE_POOL_SIZE`, idle timeout 30 s, connect timeout 10 s, and `statement_timeout` 15 s on every connection (long work must `SET LOCAL statement_timeout`). Nothing connects until the first query.

`Database.migrate` reserves one connection, takes a Postgres advisory lock (`MIGRATION_LOCK`) so only one of many starting nodes migrates, unpacks the embedded migration files into a temp folder and runs Drizzle's migrator. Drizzle applies every pending migration inside one transaction and records them in `drizzle.__drizzle_migrations`; a migration is pending when its journal `when` is later than the last applied one.

### Migrations

- SQL lives in `drizzle/NNNN_name.sql` with snapshots and `_journal.json` in `drizzle/meta/`, generated by drizzle-kit (`drizzle.config.ts`) from `src/db/schema/index.ts`.
- `scripts/embed-migrations.ts` writes `src/db/migrations.gen.ts`, which imports every `.sql` file and the journal `with { type: "file" }` so `bun build --compile` embeds them. `bun run db:generate` runs both. `test/migrations.test.ts` fails if the manifest is out of date.
- Hand-written SQL appears where drizzle-kit can't express it: the append-only trigger on `audit_event` (`0001`), the default `standard` plan and the single-default index (`0003`), hash partitioning of `sync_record` and `sync_doc_update` into 16 partitions by `space_id` (`0004`), monthly range partitioning of `usage_event` plus a default partition (`0006`), and data updates such as giving sharing plans `linkSharing` and `collaboration` (`0008`).
- Migrations must be safe to run online. See [making-changes.md](making-changes.md#add-a-table-or-column).

### Schema files

All tables are Drizzle `pgTable`s in `src/db/schema/`, re-exported by `index.ts`. `system.ts` also exports the column helpers `id()` (UUIDv7 primary key from `Bun.randomUUIDv7()`) and `createdAt()`.

| File                                       | Tables                                                                                                                                                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.ts` (generated by Better Auth's CLI) | `user`, `session`, `account`, `verification`, `passkey`, `two_factor`, `organization`, `member`, `invitation`                                                                                        |
| `system.ts`                                | `server_setting`, `audit_event`, `job`, `failed_job`, `schedule`, `web_editor_install` (the installed web editor release, one row)                                                                   |
| `plans.ts`                                 | `plan`, `entitlement` (and the `PlanFeatures`, `PlanQuotas` types)                                                                                                                                   |
| `keys.ts`                                  | `account_key`, `account_rotation`, `account_key_handoff`, `recovery_wrap`, `key_start_over`, `passkey_unlock`, `password_unlock`, `key_relay`, `device`, `space`, `space_grant`, `space_epoch_chain` |
| `sync.ts`                                  | `space_sync`, `sync_record`, `sync_doc`, `sync_doc_update`, `sync_blob`                                                                                                                              |
| `sharing.ts`                               | `space_member`, `space_invite`, `share_link`, `share_link_certificate`, `link_guest`                                                                                                                 |
| `manage.ts`                                | `service_account`, `api_key`, `idempotency_record`, `webhook_endpoint`, `webhook_delivery`                                                                                                           |
| `gateways.ts`                              | `ai_provider`, `ai_model`, `transcription_provider`, `usage_event`, `usage_threshold`                                                                                                                |
| `tasks.ts`                                 | `runner_key`, `remote_task`, `remote_task_run`, `runner_node`                                                                                                                                        |
| `passwords.ts`                             | `password_ticket` (sealed OPAQUE login states and one-time proofs)                                                                                                                                   |

Better Auth's user ids are `text`; the server's own ids are `uuid` (v7).

## Blob storage (`src/storage/blob-store.ts`)

`BlobStore` stores encrypted files and large snapshots under opaque keys such as `blobs/<space>/<blob>`. Devices move bytes directly where possible; the API hands out `BlobTicket`s (URL, method, headers) valid for 15 minutes. `createBlobStore` picks by `CILICA_STORAGE`:

- `S3BlobStore`: `Bun.s3` `S3Client`; tickets are pre-signed PUT/GET URLs.
- `DiskBlobStore`: files under `CILICA_STORAGE_DIR`. Tickets point at `/blob-data/<key>?expires=…&max=…&signature=…`, an HMAC over method, key, expiry and size limit with a key derived for `disk-blob-links`. `verifyLink` checks them; `receive` streams an upload to a `.part` file, aborting past `max` bytes, then renames into place. `path()` refuses keys outside `[a-z0-9/-]` or containing `..`.

Several nodes need S3 (disk storage is per node). The installed web editor is kept here too, as one archive per release under `web-editor/<sha256>` (see [web-pages.md](web-pages.md#where-the-build-comes-from)); it never gets a ticket.

## Multi-node adapters and limits

Each has a single-node implementation and a Valkey one, chosen in `Services.create` by `VALKEY_URL`:

| Adapter                                               | Single node                              | Clustered                                                                                                                                                                                                                                                                               | Used for                                                                                                                                                                                                              |
| ----------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Hub` (`src/realtime/hub.ts`)                         | `LocalHub`: Bun's own topic pub/sub      | `ValkeyHub`: one publisher and one subscriber connection; subscribes to `cilica:rt:<topic>` only while a local socket holds the topic, frames base64 encoded; control messages (`Revocation`) on `cilica:rt-control`, handed to every `onControl` listener (realtime and transcription) | Fanning sync updates, presence and revocations out to sockets on every node. Postgres stays the source of truth; a lost message means the device catches up on its next pull.                                         |
| `Limiter` (`src/limits/limiter.ts`)                   | `LocalLimiter`: in-memory maps           | `ValkeyLimiter`: Lua scripts under `cilica:limit:`                                                                                                                                                                                                                                      | `hit(key, limit, windowMs)` is a fixed-window rate; `acquire(key, max)` takes a concurrency slot (`Lease`), which in Valkey expires after 120 s unless renewed (renewed every 40 s) so a dead node's slots come back. |
| `AuthRateLimitStore` (`src/auth/rate-limit-store.ts`) | not used; Better Auth's own memory store | Better Auth's sign-in limits counted in the shared limiter under `auth:`                                                                                                                                                                                                                |                                                                                                                                                                                                                       |

`CircuitBreaker` (`src/limits/circuit-breaker.ts`) is per node on purpose: after 5 consecutive failures of an upstream id its circuit opens for 30 s; one success closes it.

Limiter keys in use follow `<area>:<what>:<subject>`, for example `ai:rate:<userId>`, `ai:active:<userId>`, `keys:relay:<userId>`.

## Background jobs

### `JobQueue` (`src/jobs/queue.ts`)

A Postgres-backed queue in the `job` table, so self-hosters need no broker.

- `enqueue(queue, payload, { runAt, dedupeKey, fairnessKey, maxAttempts })`: `maxAttempts` defaults to 5. A `dedupeKey` makes the insert a no-op while a job with the same queue and key exists (unique index on `(queue, dedupe_key)`).
- `register(queue, handler, { concurrency, leaseMs })`: concurrency per node (default 4, or a function read before each claim); lease default 60 s, renewed every half lease while the handler runs. Handlers get the `Job` (`attempt` counts from 1) and an `AbortSignal` that fires on shutdown.
- Claiming: one poller per registered queue, every 1 s when idle and immediately while there's a backlog. The claim takes at most one due job per `fairnessKey` per round, `FOR UPDATE SKIP LOCKED`, so workers on many nodes share queues without contention.
- Failure: retried with exponential backoff `2^attempt` seconds (capped at 1 hour, with jitter). Out of attempts, the job moves to `failed_job` (the dashboard's Jobs page; `retryFailed` puts it back). The logged and stored error is `name: message`, cut to 500 characters.
- `schedule(name, cron, queue, payload)`: upserts a `schedule` row (validated with `Bun.cron.parse`); unchanged expressions keep their next run time. Every 15 s each node fires due schedules inside a transaction with `FOR UPDATE SKIP LOCKED`, inserting one job per fire time (dedupe key `schedule:<name>:<time>`); missed fire times are skipped, not replayed.

Payloads are stored as plain JSON in `job.payload` and copied into `failed_job`. Never put content, keys or tokens in a payload; seal one-time secrets with `SecretBox` (the email outbox stores `{ sealed }`).

### Queues and recurring jobs

| Queue                          | Registered by                          | Trigger                                                                                                                                                   | Concurrency, lease, attempts                                                                                                            |
| ------------------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `email.send`                   | `EmailOutbox.registerWorker` (worker)  | `EmailOutbox.send`; payload is the sealed email                                                                                                           | 8, 60 s, 8 attempts                                                                                                                     |
| `webhooks.deliver`             | `Webhooks.registerWorker` (worker)     | `Webhooks.emit` / replay                                                                                                                                  | see [admin-and-management.md](admin-and-management.md)                                                                                  |
| `account.purge`                | `AccountPurge.registerWorker` (worker) | `AccountPurge.schedule`, dedupe by user id                                                                                                                | 2, 10 min, 10 attempts                                                                                                                  |
| `housekeeping.blobs`           | `Housekeeping` (worker)                | cron `17 * * * *` (hourly)                                                                                                                                | `Sync.sweepPendingBlobs`: unfinished uploads                                                                                            |
| `sync.checkBlob`               | `Housekeeping` (worker)                | enqueued with each blob upload ticket when blob storage can't guard uploads (S3), to run after the link expires                                           | `Sync.checkBlob`: uploads larger than declared, stored blobs replaced                                                                   |
| `housekeeping.passwordTickets` | `Housekeeping` (worker)                | cron `23 * * * *`                                                                                                                                         | `OpaquePasswords.sweep`: expired OPAQUE login states and proofs                                                                         |
| `housekeeping.relays`          | `Housekeeping` (worker)                | cron `*/5 * * * *`                                                                                                                                        | `KeyRelays.sweep`: expired key relays (they hold sealed keys)                                                                           |
| `housekeeping.invites`         | `Housekeeping` (worker)                | cron `29 * * * *`                                                                                                                                         | `Sharing.sweepInvites`: expired share invites                                                                                           |
| `housekeeping.reseal`          | `Housekeeping` (worker)                | cron `53 * * * *`, and once at start-up during a rotation                                                                                                 | `Reseal.run`: values not sealed with the current key                                                                                    |
| `housekeeping.usagePartitions` | `Housekeeping` (worker)                | cron `41 3 * * *` (daily 03:41 UTC)                                                                                                                       | `Metering.ensurePartitions`: next 3 months of `usage_event` partitions                                                                  |
| `web-editor.sync`              | `WebEditorUpdates` (worker)            | turning `webEditor.enabled` on and Check for updates now (dedupe key `sync`), each worker's start (`startup`), cron `47 */6 * * *` (`web-editor.updates`) | 1, 10 min, 1 attempt; installs the web editor or checks for a new release (see [web-pages.md](web-pages.md#where-the-build-comes-from)) |
| `remote-tasks.dispatch`        | `TaskRunnerWorker` (tasks)             | cron `* * * * *`                                                                                                                                          | 1; starts due runs (up to 200 per dispatch)                                                                                             |
| `remote-tasks.run`             | `TaskRunnerWorker` (tasks)             | dispatch and Run now                                                                                                                                      | `remoteTasks.concurrency` setting, 2 min lease, 3 attempts                                                                              |
| `remote-tasks.cleanup`         | `TaskRunnerWorker` (tasks)             | cron `37 * * * *`                                                                                                                                         | 1; drops uncollected results after 30 days and run history after 90                                                                     |

Cron expressions are evaluated by `Bun.cron` in UTC. Housekeeping handlers work in small batches and are safe on any worker.

## Logging (`src/logger.ts`)

`Logger` writes one JSON line per call to stdout: `{ time, level, message, ...fields }`. `child(fields)` adds fields to every line (services use `{ component: "jobs" | "email" | "realtime" | "ai" | … }`).

Redaction is by field name, case-insensitive substring, applied recursively (6 levels deep) by `redact`:

- Values of fields whose name contains `password`, `secret`, `token`, `authorization`, `cookie`, `apikey`, `api_key`, `key`, `signature`, `ciphertext`, `body`, `content`, `plaintext`, `wrap` or `seal` become `"[redacted]"`.
- String fields whose name contains `email`, and any string value that is an email address (a mail's `to`), become `email:<10 hex>`, an HMAC keyed from the master key, so a log reader can't confirm a guessed address.
- `Uint8Array`/`ArrayBuffer` become `"[bytes]"`; an `Error` becomes `{ name, message }` only.

The message is never redacted, so it must be a fixed string: put values in fields. Because `key` is a redacted substring, a field like `keyId` or `publicKey` is redacted too; pick another name if the value must be visible.

## Audit log (`src/audit/audit-log.ts`)

`AuditLog.record(actor, { action, targetType, targetId, before, after }, tx?)` inserts into `audit_event`. Pass the transaction handle so the entry commits with the change. `Actor` is `{ type: "user" | "service" | "system", id?, ip?, requestId? }`; `SYSTEM` is the server acting on its own. Actions are dotted verbs (`setting.update`, `account.delete`, `webhook.create`). `before`/`after` go through the same redaction as logs, except that fields containing `email` stay readable at any depth (admins need to see whose account changed). A trigger from migration `0001` refuses every UPDATE and DELETE on the table. `list` reads newest first from the reader with an id cursor, at most 200.

## Server-side crypto (`src/crypto/`)

| File            | Holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secret-box.ts` | `deriveKey(master, purpose)`: HKDF-SHA-256, salt `cilica-server/v1`, info = purpose, 32 bytes. `SecretBox`: AES-256-GCM for the server's own secrets, format `cs1.<keyId>.<base64url(iv‖ciphertext)>`, bound to a context string as additional data (a value copied to another row fails to open). `open` tries the current and the previous master key; `needsReseal` flags values sealed with the old one. Also `randomToken`, `sha256Hex`, `hmacHex`, `safeEqual` (constant-time). |
| `envelope.ts`   | `readEnvelopeHeader` / `checkEnvelope`: reads the 54-byte plaintext header of a content envelope (crypto.md §7: version, kind, space, epoch, object, author device) and refuses envelopes whose claims don't match the request. Never opens the body.                                                                                                                                                                                                                                 |
| `signatures.ts` | Ed25519 verification (`verifyEd25519`) and the exact signed messages of crypto.md: device certificates, space grants, device rebind, rotation statements, passkey certificates, link and guest certificates, link sessions. Clients verify the same signatures.                                                                                                                                                                                                                       |
| `tickets.ts`    | `Tickets`: one-minute, single-use HMAC tickets for opening a WebSocket (browsers can't set headers on one). Each purpose has its own derived key; `redeem` uses a ticket up through the shared `Limiter`, so it opens one connection across every node.                                                                                                                                                                                                                               |

Derived key purposes in use: `secrets-at-rest` (SecretBox), `log-fingerprint`, `better-auth` (Better Auth's secrets, one per master key, each versioned by a number taken from the key itself; see `authSecrets` in `src/auth/auth.ts`), `disk-blob-links`, `realtime-tickets`, `transcription-tickets`, `link-sessions`, `task-runner-job-token`, `device-rebind-challenge`. A new purpose string gives an independent key; never reuse one for a different job.

**Rotating the master key.** Set the new key as `CILICA_MASTER_KEY` and the old one as `CILICA_MASTER_KEY_PREVIOUS`. `SecretBox` opens values under either key, and Better Auth opens what it encrypted (two-factor secrets, backup codes) under either key's version. Worker nodes run `Reseal` (`src/crypto/reseal.ts`, job `housekeeping.reseal`) hourly at :53, and once at start-up while a previous key is set. It re-seals, in batches of 200, every value not sealed with the current key: secret settings, AI and transcription provider keys, webhook secrets, API key signing secrets, runner key secrets, task keys at rest, report details and keys, emails waiting in `job` or `failed_job`, and Better Auth's two-factor secrets and backup codes. Each write is conditional on the row still holding what was read, so a concurrent change wins. It logs counts only; when nothing is left it logs that `CILICA_MASTER_KEY_PREVIOUS` can be removed once every node runs with the new key. A value neither key opens is counted as failed, logged by target and row (never by value) and left alone. The hourly run also moves Better Auth values an earlier build labelled `$ba$2$` onto the current key's own version, so upgrade to this build and let it run before rotating.

A rotation must restart every node together, not one by one: re-sealing starts as soon as the first node with the new key starts, and a node still running with only the old key can't open what has been re-sealed (or anything newly sealed) until it restarts with the new key. Short-lived derived values (tickets, blob links, link sessions, job tokens) are signed only with the current key, so outstanding ones stop working at rotation, and browsers signed in with a session cookie sign in again.

## Outbound address checks (`src/net/private-address.ts`)

`resolveHost(url)` resolves a host (`Bun.dns.lookup`, or the literal address) and returns its reach, `public`, `private` (any address in 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, 100.64/10, 0/8, fc00::/7 or fe80::/10, by `isPrivateAddress`; IPv6 that carries an IPv4 address (mapped, compatible including ::1 and ::, NAT64, 6to4) is judged by it, and local-use NAT64 and Teredo count as private; see [gateways-and-tasks.md](gateways-and-tasks.md)) or `unresolved`, with one of its addresses to connect to (`reachOf` returns the reach alone). Webhooks (`src/webhooks/webhooks.ts`) and `UpstreamPolicy` (`src/providers/upstream.ts`, for AI and transcription providers) call it before contacting an address someone typed, gated by `CILICA_WEBHOOKS_ALLOW_PRIVATE` and `CILICA_PROVIDERS_ALLOW_PRIVATE`, and make the call through the `PinnedHost` (`src/net/pinned-host.ts`) the check returns: it connects to the checked IP, sending the host name in the `Host` header and, over TLS, as the server name (so the certificate is still checked against the name), and refuses requests to any other host, port or scheme. A second DNS answer can't redirect the call (DNS rebinding). Where any address is allowed (a secure scheme with private hosts allowed), nothing is looked up or pinned.

## Protobuf (`proto/`, `src/proto/`)

The sync protocol is `proto/cilica/sync/v1/sync.proto` (package `cilica.sync.v1`): records, document updates and logs, snapshots, push/changes, blob tickets, and the realtime `ClientFrame`/`ServerFrame` messages. Its header comment lists the HTTP endpoints. `bun run proto` runs `buf lint` (STANDARD rules) and `buf generate` (`buf.gen.yaml`: `protoc-gen-es`, TypeScript, into `src/proto/`), producing `src/proto/cilica/sync/v1/sync_pb.ts`. Never edit the generated file. `buf.yaml` sets `WIRE_JSON` breaking-change rules.

Sync routes (`src/sync/routes.ts`) take and return `application/x-protobuf` via `fromBinary`/`toBinary`; realtime sends binary frames. Every other API is JSON. The app has its own copy at `crates/sync/proto/cilica/sync/v1/sync.proto` in the app repo; keep the two identical. Changes must stay wire compatible with clients on the previous protocol version (`MIN_PROTOCOL_VERSION` in `src/capabilities/capabilities.ts`).

## The capabilities document

`GET /.well-known/cilica` (`Capabilities.document`) is public: server name, version (from `package.json`), protocol `{ current: 1, minimum: 1 }`, sign-in methods (`passkey` always true, `social` empty), sign-up policy, `features` from the registered probes (each present only when available), non-empty operator links, and `limits.maxUploadBytes` (512 MiB). Probes run on every request, so they must stay cheap. The app builds its UI from it.

## Request lifecycle

A desktop device pushing changes, `POST /api/v1/sync/push` with `Authorization: Bearer <session>`, `X-Cilica-Device: <id>`, a protobuf body:

1. `Bun.serve.fetch` (`main.ts`): `SocketRouter.upgrade` returns `null` (not a socket path), so `HttpApp.hono.fetch` handles it.
2. `requestId` assigns an id; `secureHeaders` will add strict headers to the response.
3. The body limit middleware skips `/api/v1/sync/` (sync sets its own).
4. `adminExposure` passes (not a dashboard path). `sameOriginWrites` passes: the request has an `Authorization` header.
5. Hono matches `/api/v1/sync/*` (mounted before the session-only modules). `syncRoutes` runs its middleware: `requireActor` → `requireSession` (Better Auth checks the bearer token, refusing suspended accounts) → `requireDevice` (the device belongs to this account and session).
6. The handler decodes `PushRequest` with `fromBinary`, and `Sync` checks each envelope header against the space, item, device and epoch (`checkEnvelope`), the space role, the owner's plan (`Entitlements`: `features.sync`, storage quota), then writes in a transaction on `db.primary`.
7. `Sync.onPush` listeners fire; `Realtime` publishes `SpaceChanged` and `DocUpdates` frames through the `Hub` to subscribers on every node.
8. The handler answers a `PushResponse` with `toBinary` and `content-type: application/x-protobuf`.
9. On any `HttpError` (for example a 403 for a viewer's push), `onError` answers `{ error: { code, message, requestId } }`. On anything else, it logs `unhandled request error` with the request id and answers a generic 500.

Admin and management requests follow the same path into `ManagementRouter`, which validates input with each operation's zod schemas, checks scopes, builds an `Actor` (with `ClientAddress` IP and request id) and runs the operation, whose changes are audited ([admin-and-management.md](admin-and-management.md)).

## Security and privacy invariants

- Content, space keys, account keys, recovery wraps, passkey wraps, relay bundles and task keys are ciphertext or sealed to clients; the server stores and relays them but never opens them. No endpoint, log line, job payload or audit entry may hold plaintext content or keys.
- The server's own secrets are sealed with `SecretBox` and bound to a context; secret settings are never returned by the dashboard or API, only replaced.
- Tokens and API keys are stored as hashes (`sha256Hex`), compared with `safeEqual`.
- Logs go through `Logger` with structured fields; redaction is by field name. Privacy tests (`test/logger.test.ts`, `test/gateway-privacy.test.ts`, `test/sharing-privacy.test.ts`, `test/passkeys-privacy.test.ts`) send marker values through and fail if any reaches a log line or row.
- Every admin and management change calls `AuditLog.record` in the same transaction; the audit table can't be updated or deleted.
- Browser sessions can only change things from this server's own origins (`sameOriginWrites`); pages set strict CSPs.
- Client addresses come only from `ClientAddress`, so a client can't pick its own by sending headers.
- Outbound calls to typed addresses are checked with `resolveHost` and made through the `PinnedHost` the check returns.

## Directory map

### `src/`

| Path             | Holds                                                                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `main.ts`        | The `cilica-server` command: `serve`, `migrate`, `keygen`, `healthcheck`, `setup-code`, `reset-two-factor`; roles; shutdown.                                                                                                                           |
| `services.ts`    | `Services`: builds and wires every long-lived service.                                                                                                                                                                                                 |
| `config.ts`      | `Config`, `ConfigError`, `ROLES`, the environment schema.                                                                                                                                                                                              |
| `logger.ts`      | `Logger` and `redact`.                                                                                                                                                                                                                                 |
| `account/`       | `accounts.ts` (provisioning, suspend/restore), `organizations.ts`, `purge.ts` (`AccountPurge` job), `routes.ts` (`/api/v1/me`), `setup.ts` (first-run owner setup code and `/api/setup`).                                                              |
| `admin/`         | `pages.ts` (`AdminPages`, `adminExposure`), `access.ts` (what each role sees), `client/` (the React dashboard, bundled by Bun's HTML import).                                                                                                          |
| `ai/`            | `gateway.ts` (`AiGateway`), `providers.ts` (`AiProviders`), `routes.ts` (`/api/v1/ai/*`), `usage-meter.ts` (token counting from streams).                                                                                                              |
| `audit/`         | `audit-log.ts` (`AuditLog`, `Actor`, `SYSTEM`).                                                                                                                                                                                                        |
| `auth/`          | `auth.ts` (`createAuth`: Better Auth with its plugins), `opaque.ts` (`OpaquePasswords`, OPAQUE passwords), `roles.ts` (admin roles), `signup-policy.ts`, `rate-limit-store.ts`.                                                                        |
| `capabilities/`  | `capabilities.ts`: the public document, feature names, protocol versions, upload limit.                                                                                                                                                                |
| `crypto/`        | `secret-box.ts`, `reseal.ts` (`Reseal`: re-sealing after a master key rotation), `envelope.ts`, `signatures.ts`, `tickets.ts`.                                                                                                                         |
| `db/`            | `database.ts` (`Database`), `locks.ts` (`lockFor`, `lockActorId`: transaction-scoped advisory locks), `migrations.gen.ts` (generated), `schema/` (tables, one file per area).                                                                          |
| `email/`         | `mailer.ts` (SMTP via nodemailer, Resend, Postmark, or `log`), `outbox.ts` (sealed email jobs), `templates.ts`.                                                                                                                                        |
| `http/`          | `app.ts` (`HttpApp`), `client-ip.ts`, `dev-reload.ts`, `errors.ts`, `origin.ts`, `session.ts`, `sockets.ts`.                                                                                                                                           |
| `jobs/`          | `queue.ts` (`JobQueue`), `housekeeping.ts`.                                                                                                                                                                                                            |
| `keys/`          | `keys.ts` (account keys, devices, spaces, grants, rotations), `password-unlock.ts` (`PasswordUnlock`), `passkeys.ts` (`PasskeyUnlock`), `relays.ts` (`KeyRelays`), `routes.ts` (key routes, `requireDevice`, `parse`, `b64`).                          |
| `limits/`        | `limiter.ts` (`Limiter`, local and Valkey), `circuit-breaker.ts`.                                                                                                                                                                                      |
| `manage/`        | `operation.ts` (the `Operation` type), `operations/*.ts` (every admin action, grouped), `router.ts` (`ManagementRouter`: API key and dashboard doors, idempotency, OpenAPI), `scopes.ts`, `api-keys.ts`, `insights.ts` (overview and health).          |
| `net/`           | `private-address.ts` (`isPrivateAddress`, `resolveHost`, `reachOf`), `pinned-host.ts` (`PinnedHost`: calls made to the checked IP).                                                                                                                    |
| `plans/`         | `entitlements.ts` (`Entitlements`: what an account can use), `plan-admin.ts` (`PlanAdmin`, plan and entitlement schemas).                                                                                                                              |
| `proto/`         | Generated protobuf-es code.                                                                                                                                                                                                                            |
| `providers/`     | `upstream.ts` (`UpstreamPolicy`: provider address rules), `provider-keys.ts` (sealing provider API keys).                                                                                                                                              |
| `realtime/`      | `hub.ts`, `realtime.ts` (`Realtime`: sockets, subscriptions, presence), `routes.ts` (tickets).                                                                                                                                                         |
| `settings/`      | `catalog.ts` (`SETTINGS`), `settings.ts` (`Settings`).                                                                                                                                                                                                 |
| `sharing/`       | `sharing.ts` (members, invites, links), `links.ts` (`LinkAccess`: link sessions), `moderation.ts`, `actor.ts` (`requireActor`), `routes.ts`.                                                                                                           |
| `storage/`       | `blob-store.ts`.                                                                                                                                                                                                                                       |
| `sync/`          | `sync.ts` (`Sync`), `routes.ts` (protobuf sync API and `/blob-data`).                                                                                                                                                                                  |
| `tasks/`         | `remote-tasks.ts`, `schedule.ts`, `task-runner-worker.ts`, `runner-binary.ts`, `runner-keys.ts`, `job-tokens.ts`, `routes.ts`.                                                                                                                         |
| `transcription/` | `relay.ts` (`TranscriptionRelay`), `providers.ts`, `dialects.ts`, `routes.ts`.                                                                                                                                                                         |
| `types/`         | `files.d.ts` (module types for `{ type: "file" }` imports).                                                                                                                                                                                            |
| `usage/`         | `metering.ts` (`Metering`: quotas, the `usage_event` ledger, thresholds, partitions).                                                                                                                                                                  |
| `web/`           | Account pages: `pages.ts` (`WebPages`), `bundle.ts` (`HtmlBundle`, page CSP), `paths.ts`, `client/` (React app).                                                                                                                                       |
| `web-editor/`    | `/app`, `/unlock`, `/start-over`, `/shared`: `routes.ts` (`WebEditor`), `access.ts` (`WebEditorAccess`), `files.ts` (`WebEditorFiles`), `release.ts` (`WebEditorReleases`: GitHub's releases), `updates.ts` (`WebEditorUpdates`: install and updates). |
| `webhooks/`      | `webhooks.ts` (`Webhooks`, `EVENTS`).                                                                                                                                                                                                                  |

### Other top-level paths

| Path                                 | Holds                                                                                                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/`                              | `*.test.ts` (one file per area), `harness.ts` (`createTestServer`), `support/` (`accounts.ts`, `client-keys.ts`, `upstreams.ts`). See [testing.md](testing.md). |
| `scripts/build.ts`                   | Compiles `dist/cilica-server` (without the web editor, which servers download when it's turned on).                                                             |
| `scripts/fake-web-editor-release.ts` | `bun run web-editor:fake`: a fake of GitHub's releases serving a small web editor archive, for trying the install and update flow; the tests use it too.        |
| `scripts/fmt.ts`                     | What `bun fmt` runs here: formats only the files named, refuses a bare run or `--changed`.                                                                      |
| `scripts/embed-migrations.ts`        | Writes `src/db/migrations.gen.ts`.                                                                                                                              |
| `scripts/auth-cli.ts`                | Builds a placeholder Better Auth instance for `bun run db:auth-schema`.                                                                                         |
| `drizzle/`                           | Migration SQL, `meta/` snapshots and `_journal.json`.                                                                                                           |
| `drizzle.config.ts`                  | drizzle-kit settings (Postgres, snake_case, schema `src/db/schema/index.ts`).                                                                                   |
| `proto/`                             | `cilica/sync/v1/sync.proto`; `buf.yaml`, `buf.gen.yaml` at the root.                                                                                            |
| `Dockerfile`, `compose.yaml`         | Container build and self-host stack.                                                                                                                            |
| `docs/admin-design-system/`          | The dashboard's design system (`README.md`, `tokens.json`, `preview.html`).                                                                                     |
| `data/`, `dist/`                     | Local disk blobs and build output.                                                                                                                              |

## Glossary

| Term                   | Meaning                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account                | A Better Auth `user` row; a person who can sign in. Admins are accounts with an admin role (`owner`, `admin`, `support`, `billing`).                                            |
| Account keys           | The account's signing (Ed25519) and encryption (X25519) public keys in `account_key`. Private halves never leave devices. Rotated to a new generation when a device is removed. |
| Device                 | A registered client (desktop or `web` browser) in `device`, certified by the account signing key and bound to a session. Requests name it in `X-Cilica-Device`.                 |
| Space                  | A unit of encrypted data with its own key epochs: a personal space or a shared note. Members get the space key through signed grants (`space_grant`).                           |
| Epoch                  | A space key generation. Envelopes may use the current epoch or an older one; never a newer one.                                                                                 |
| Envelope               | An encrypted item (record, doc update, snapshot, presence) with a plaintext header the server checks.                                                                           |
| Record / doc / blob    | Sync's three kinds of data: small encrypted records, note bodies as update logs with snapshots, and files in blob storage.                                                      |
| Plan                   | A named bundle of features and quotas in `plan`; one is the default. Add-on plans stack on a base plan.                                                                         |
| Entitlement            | A grant of a plan to a user or organisation, with overrides, `validUntil` and grace days. Set by admins or a billing service.                                                   |
| Effective entitlements | What `Entitlements.forUser` resolves: base plan + add-ons + overrides, state `active`, `grace` or `lapsed`.                                                                     |
| Feature                | A plan switch (`sync`, `backup`, `webEditor`, `sharing`, `linkSharing`, `collaboration`, `transcription`, `ai`, `remoteTasks`).                                                 |
| Quota                  | A plan number (`storageBytes`, `transcriptionSecondsPerMonth`, `aiCreditsPerMonth`, `seats`, `remoteTasks`); missing means unlimited.                                           |
| Capability             | A feature the server offers right now, listed in `/.well-known/cilica` by a registered probe. Includes the server-only `passkeyUnlock`.                                         |
| Setting                | A runtime value in the `SETTINGS` catalogue, stored in `server_setting`, optionally locked by an environment variable.                                                          |
| Scope                  | A permission for an operation (`accounts:read`, `settings:write`, …). API keys hold scopes; admin roles grant fixed sets (`ROLE_SCOPES`).                                       |
| Operation              | One admin action defined once in `src/manage/operations/` and served by both the management API and the dashboard.                                                              |
| Service account        | The identity behind management API keys (`service_account`, `api_key`).                                                                                                         |
| Actor                  | Who did something, for the audit log: a user, a service, or the system.                                                                                                         |
| Link                   | A share link to one note; opened with its key in the URL fragment, giving a link session (`cilica-link.…` bearer). Guests have their own keys.                                  |
| Relay (key relay)      | A ten-minute row in `key_relay` that passes sealed keys between the desktop app and a browser at `/unlock`.                                                                     |
| Transcription relay    | `TranscriptionRelay`: proxies the app's audio to a cloud speech-to-text provider with the server's key.                                                                         |
| Gateway                | `AiGateway`: proxies the app's AI requests to a provider with the server's key, metered per account.                                                                            |
| Runner                 | `cilica-task-runner`, the Rust process from the app repo that runs one remote task; has its own key pair (`runner_key`).                                                        |
| Job token              | A short-lived `cilica-run.…` token a runner process uses to read the owner's personal space and the AI gateway.                                                                 |
| Job / schedule         | A row in `job` processed by the queue; a `schedule` row enqueues a job on a cron expression.                                                                                    |
| Hub                    | The realtime fan-out adapter (local or Valkey).                                                                                                                                 |
| Ticket                 | A one-minute HMAC string that lets a device open a WebSocket.                                                                                                                   |
| Master key             | `CILICA_MASTER_KEY`, the root of every server-side derived key.                                                                                                                 |
| Sealed value           | A `SecretBox` output (`cs1.…`), openable only by this server and only for its context.                                                                                          |
