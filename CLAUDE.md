# Cilica Server

The sync server for Cilica, a private, local-first notes app. It adds end-to-end encrypted sync and backup, sharing and realtime collaboration, cloud transcription and AI gateways, remote scheduled tasks, a built-in admin dashboard and a management API. Cilica Cloud and self-hosters run the **exact same build**.

Read before writing code:

- `docs/README.md`: the guide to this server. Start with `docs/architecture.md`, then the doc for the area you're changing, and follow `docs/making-changes.md` and `docs/testing.md`. Keep these docs current: a change that alters behaviour, a route, a table, a setting or a rule updates the doc that describes it in the same change.
- The plan: `../Cilica/docs/proposals/server-plan.md` (in the app repo). It decides the shape of every system here.
- The encryption format: `../Cilica/docs/sync/crypto.md`. The server never decrypts content; clients do.
- `docs/admin-design-system/` for anything in the admin dashboard (approved design system only).

## Commands

| What                                                             | Command                                                                                                                                                  |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run in development (hot reload; open pages reload by themselves) | `bun run dev` (needs `.env`; copy `.env.example` and fill `CILICA_MASTER_KEY` from `bun src/main.ts keygen`)                                             |
| Typecheck                                                        | `bun run typecheck`                                                                                                                                      |
| Format the files you changed                                     | `bun fmt <files>`                                                                                                                                        |
| Test (needs a local Postgres with a `cilica_test` database)      | `bun test`                                                                                                                                               |
| Generate a migration after changing `src/db/schema/`             | `bun --bun x drizzle-kit generate --name <what_changed> && bun scripts/embed-migrations.ts` (`bun run db:generate` does the same with a random name)     |
| Regenerate Better Auth's tables after changing plugins           | `bun run db:auth-schema`, then `db:generate`                                                                                                             |
| Build the single binary, web editor embedded                     | `CILICA_WEB_EDITOR_BUILD=../Cilica/apps/desktop/dist-web bun run build` (`scripts/build.ts`)                                                             |
| Serve the web editor in development                              | Set `CILICA_WEB_EDITOR_DIR=../Cilica/apps/desktop/dist-web` in `.env`; in the app, `bun run watch:web` rebuilds it on every change and open pages reload |

## Rules

- **Bun first.** Use Bun's built-ins before adding a package: `Bun.serve`, `Bun.sql`, `Bun.redis`, `Bun.s3`, `Bun.password`, `Bun.CryptoHasher`, Web Crypto, `Bun.cron`, `bun test`, HTML imports for frontends (no Vite), `Bun.file`, `Bun.$`. A new dependency needs a stated reason a built-in can't meet. Add with `bun add` (never hand-type versions). Bun's API docs are in `node_modules/bun-types/docs/`.
- **No content, keys or tokens in the server's hands.** Content arrives encrypted and stays that way. Never add an endpoint, log line, job payload or audit entry that could hold plaintext content or keys. One-time secrets that must pass through a job are sealed with `SecretBox`.
- **One build for every scale.** Nothing Cilica-only lives here (payments are in a separate billing service that uses the management API). Anything that needs shared state across nodes goes through an adapter with a single-node implementation, so self-hosters only need Postgres.
- **Logs** go through `Logger` with structured fields, never values interpolated into messages. Redaction is by field name.
- **Admin actions are audited.** Every change made from the dashboard or management API calls `AuditLog.record` in the same transaction.
- **Errors** thrown to clients are `HttpError`s whose messages are written for people: what went wrong and what to do next. Sentence case, plain verbs, no emoji.
- **Code style:** related state and behaviour grouped in classes; a `/** */` doc comment on every class, function and method (purpose and non-obvious contract, minimal); brief heading comments above each group of lines inside bodies; `// ---------- Section ---------- //` dividers in multi-section files.
- **IDs** are UUIDv7 (`Bun.randomUUIDv7()`).
- **Migrations** are generated by drizzle-kit and must be safe to run online (expand, migrate, contract; no long locks).
- **Tests** run against a real Postgres. Every feature gets tests, including a check that sensitive values never reach logs.
- **Formatting:** `bun fmt` only the files you changed. A bare `bun fmt` or `--changed` would rewrite other sessions' work in progress in this shared checkout, so `scripts/fmt.ts` refuses them.
- **Git:** never push. Never add attribution lines to commits.
- **Web editor:** the app repository builds it (`apps/desktop/dist-web`); `src/web-editor/` only serves it at `/app` and decides who may open it (`WebEditorAccess`: the `webEditor.enabled` setting, a build, the `webEditor` entitlement). Its page keeps its own CSP (`webEditorCsp`); never loosen it for convenience. Browsers are devices with platform `web`, refused everywhere the web editor isn't open to them.
- **Licence:** the Cilica Server License (`LICENSE.md`). It's source-available; never call it open source.
