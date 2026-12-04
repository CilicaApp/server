# Cilica server docs

How the Cilica server works, what each part is for, and how to change it safely. Written so someone with no context (a new contributor or a coding agent) can find their way around from here alone. `CLAUDE.md` at the repo root holds the rules; these docs hold the detail behind them.

## Where to start

1. [architecture.md](architecture.md): what the server is and isn't, the `cilica-server` command and its roles, how `Services` wires everything, configuration, the HTTP layer, the database, storage, jobs, logging, audit, server-side crypto, a request walked through end to end, the directory map and a glossary.
2. The doc for the area you're changing (below).
3. [making-changes.md](making-changes.md) for the recipe (route, table, setting, feature, job, operation, error, release) and the checklist to run before you finish.
4. [testing.md](testing.md) for how tests run against a real Postgres and how to write one, including the privacy tests every feature needs.

## Areas

| Doc                                                   | Covers                                                                                                                                                                                                                                               |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [auth-and-accounts.md](auth-and-accounts.md)          | Better Auth configuration, sign-in methods, desktop sign-in (redirect and device code), sessions, sign-up policy, accounts, organisations, purging, first-run setup, plans and entitlements, the capabilities document, settings, rate limits, email |
| [sync-keys-and-sharing.md](sync-keys-and-sharing.md)  | The trust boundary (what the server can and can't see), keys and devices, recovery, rotation, password and passkey unlock, key relays, spaces and sync, blobs, quotas, sharing, invites, links, moderation, realtime                                 |
| [gateways-and-tasks.md](gateways-and-tasks.md)        | The AI gateway, provider keys and upstream address checks, the transcription relay, usage metering, remote tasks and the task runner, webhooks                                                                                                       |
| [admin-and-management.md](admin-and-management.md)    | The admin dashboard (access, roles, step-up, pages, client code), the management API (operations, scopes, API keys, signing, OpenAPI), auditing, how to add an operation end to end                                                                  |
| [web-pages.md](web-pages.md)                          | The server's own account pages (sign-in, sign-up, device sign-in, reset), the web editor at `/app`, `/shared/<id>` and `/unlock`, their CSPs and how the build is found                                                                              |
| [admin-design-system/](admin-design-system/README.md) | The approved design system every dashboard screen follows                                                                                                                                                                                            |
| [known-issues.md](known-issues.md)                    | Problems found in the code that aren't fixed yet                                                                                                                                                                                                     |

## Outside this repo

The app repository (`../client`) holds the documents the server is built against:

- `docs/proposals/server-plan.md`: the plan that decides the shape of every system. Code cites it as "plan §N".
- `docs/sync/crypto.md`: the encryption format. Code cites it as "crypto.md §N". The server never decrypts content.
- `docs/sync/server-api.md`: the client API contract the app and the web editor rely on. A route change here changes that document too.
- `crates/runner`: the `cilica-task-runner` binary that runs remote tasks.
- `apps/desktop` (`bun run build:web`): the web editor build the server serves at `/app`.

## Keeping these docs true

They describe the code as it is now. When a change alters behaviour, a route, a table, a setting, a limit or a rule, update the doc that describes it in the same change, and remove an entry from [known-issues.md](known-issues.md) when you fix it.
