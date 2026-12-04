# Cilica Server

The server behind Cilica's sync, sharing, collaboration and cloud features. Notes are end-to-end encrypted on people's devices; the server stores and relays ciphertext it can't read.

Cilica Cloud runs this exact build. You can run it yourself too: free for personal use and organisations of up to 10 people under the [Cilica Server License](LICENSE.md).

## Run it

You need [Bun](https://bun.sh) and PostgreSQL.

```bash
cp .env.example .env
bun src/main.ts keygen   # paste the output into CILICA_MASTER_KEY in .env
bun install
bun run dev
```

The server listens on port 8080 and applies database migrations on start. With `NODE_ENV=development`, open pages reload by themselves: the account pages and the dashboard when their sources change, the web editor when its build finishes (see Web editor), and every page after a server code change. A same-origin script (`/__dev/reload.js`) listens on `/__dev/reload`, so the pages' CSPs are the same as in production; it's never served outside development.

## Configuration

Settings needed at start-up come from environment variables (see `src/config.ts` and `.env.example`). Everything else is managed in the admin dashboard, and any of those settings can be fixed by an environment variable instead.

`CILICA_MASTER_KEY` protects the server's own secrets (provider keys, email credentials). Keep it safe and back it up: without it those settings can't be read. To rotate it, set the new key as `CILICA_MASTER_KEY` and the old one as `CILICA_MASTER_KEY_PREVIOUS`, and restart every node together rather than one at a time (a node still on the old key can't read secrets sealed with the new one). Worker nodes then re-seal every secret with the new key (on start, then hourly) and log when nothing is left under the old one; remove `CILICA_MASTER_KEY_PREVIOUS` after that. Browsers signed in with a session cookie sign in again after a rotation.

## Admin dashboard

The dashboard is built in and served at `/admin`. On a fresh server, the log prints a one-time setup link (`/admin/setup?code=…`) for creating the owner account; `cilica-server setup-code` prints a new one if the log is lost. Admins sign in with a passkey or two-factor, dashboard sign-ins last 12 hours, and destructive actions ask them to confirm it's them again.

- `CILICA_ADMIN_ENABLED=false` turns the dashboard and its API (`/api/admin`) off.
- `CILICA_ADMIN_PORT` serves the dashboard on its own port, bound on `CILICA_HOST`, and removes it from the public port. Keep that port off the internet (Cilica Cloud only reaches it from its internal network). `CILICA_ADMIN_URL` is the address admins open, when it isn't the public host on that port; it must be on the same site as `CILICA_PUBLIC_URL` (the same host or a subdomain) so passkeys work.

The management API (`/api/manage/v1`, OpenAPI document at `/api/manage/v1/openapi.json`) offers every dashboard action to other services and stays on the public port.

## Web editor

Every server can serve Cilica in the browser at `/app` for people whose plan includes the web editor (the `webEditor` feature). It's the desktop app's own interface with a browser backend: notes stay end-to-end encrypted, and a browser unlocks with the password it signed in with, a passkey or the recovery key, like a new computer. Signing out wipes the browser's keys and its copy of the notes.

It's off until you turn it on in the dashboard (Services › Web editor) or with `CILICA_WEB_EDITOR=true`. Turning it on makes the server download the latest release of the app's web build from GitHub (`CilicaApp/client`), check it against the SHA-256 the release publishes, keep it in its storage (`CILICA_STORAGE_DIR`, or the S3 bucket, so every node serves the same one) and serve it at `/app` within seconds. The dashboard's switch shows it's working until then; if the download fails it turns back off and says why, with Try again. While it's on, the server checks for a new release every 6 hours and installs it ("Keep the web editor up to date", or `CILICA_WEB_EDITOR_AUTO_UPDATE=false`); Check for updates now does it at once. The checks run on worker nodes, one at a time across the cluster, and every install and failure is in the audit log. Off, the server doesn't contact GitHub: `/app` says it's off, browsers already signed in stop working, and the capabilities document stops listing it. A release installed earlier stays, so shared links (`/shared/<id>#<key>`) and passkey unlock still open: a link is its owner's choice to let people open one note. A server that never turned the web editor on can't open those either.

**Sharing.** People whose plan includes `sharing` can share a note with others who have an account here (who don't need a plan), found by email or among the members of their organisations, and, with `linkSharing`, with anyone who has its link. Someone without an account can get an email from the server inviting them to sign up (offered only where the sign-up policy would let them), and the note is shared with them once they have; that email carries no key. The note's link, which does carry its key, only ever goes from the owner's own mail app. A share never gets round the sign-up policy. `collaboration` shows people's cursors and presence as they edit. Turn each off in the dashboard (Settings) or with `CILICA_SHARING=false`, `CILICA_SHARING_LINKS=false` and `CILICA_COLLABORATION=false`; `CILICA_INVITE_DAYS` sets how long invites stay open (14). The dashboard's Moderation page shows shared notes and links by their metadata only, where an admin can revoke a link. Shared notes stay private and end-to-end encrypted: there's no way to report one or hand its key to an admin.

**Password unlock.** Passwords use OPAQUE (RFC 9807), so the server never sees them, and signing in gives the device a key the server never learns, which opens the person's account keys sealed to it (`password_unlock`, `docs/sync/crypto.md` §20 in the app repository). Adding a device is signing in. Password rules (`auth.password*` settings) are published in the capabilities document and checked where people choose a password.

**Passkey unlock.** A passkey can also unlock someone's notes on a new computer or browser, without the password or the recovery key (`docs/sync/crypto.md` §11 and §18 in the app repository). The passkey's PRF output never leaves the browser; the server keeps, per passkey, a certificate signed by the account's key (which it checks) and the account's keys sealed to the passkey (which it can't open), in `passkey_unlock`. The desktop app hands keys to and from the browser through short-lived key relays (`key_relay`, ten minutes, swept every five) at `/unlock`, which serves the web build to anyone whenever the build is installed, even with the web editor turned off: it only passes keys to the app on the same computer. The capabilities document lists `passkeyUnlock` while it's available. Removing a passkey that unlocked marks the account (`account_key.rotation_pending`) until its next desktop device online moves it to new keys. The routes are `/api/v1/keys/passkeys…` and `/api/v1/keys/relays…`, described with the rest of the client API in the app repository's `docs/sync/server-api.md`.

The web editor is built in the app repository (`bun run build:web` there, into `apps/desktop/dist-web`), and each app release publishes it as `cilica-web-<version>.tar.gz`. To serve a build of your own instead (when you work on it, or on a server that can't reach GitHub), set `CILICA_WEB_EDITOR_DIR` to its folder: the server then never downloads or updates it. In the app repository, `bun run watch:web` rebuilds it on every change, and open pages reload when each build finishes. In Docker, mount the folder and point the variable at it.

To try the download and update flow without a real release, run `bun run web-editor:fake` (a fake of GitHub's releases that serves a small archive), set `CILICA_WEB_EDITOR_RELEASES_URL=http://localhost:8787` (and no `CILICA_WEB_EDITOR_DIR`), and turn the web editor on; `docs/web-pages.md` walks through failures and updates. The same variable points the server at a mirror of the releases.

Until a release is installed, `/app` says the web editor isn't installed. The editor's page gets its own strict Content-Security-Policy (same-origin scripts, styles and fonts; WebAssembly; a per-response style nonce; Trusted Types required, through the page's sanitising default policy; no framing), cross-origin isolation, and `no-store`; its hashed assets are cached for a year, so updates roll out on the next load. With S3 storage, the policy also allows the storage endpoint for downloading files.

## Self-host with Docker

```bash
cp .env.example .env          # set CILICA_PUBLIC_URL (https) and POSTGRES_PASSWORD
docker compose run --rm server keygen   # paste into CILICA_MASTER_KEY in .env
docker compose up -d
docker compose logs server    # the first start prints a setup link for creating the owner
```

The server listens on 127.0.0.1:8080; put a reverse proxy with TLS (Caddy, nginx) in front of it and set `CILICA_TRUSTED_PROXIES=true`. The image always runs in production mode, whatever `.env` says, so `CILICA_PUBLIC_URL` must be the `https://` address the proxy serves. Files people upload go to the `blobs` volume, which the server's non-root user owns, and so does the web editor once you turn it on (under `web-editor/`); the server needs to reach `api.github.com` and `github.com` for that.

**Client addresses.** Rate limits, API key address allowlists and the audit log use each request's client address. With no trusted proxies it's the connection's own address. `CILICA_TRUSTED_PROXIES` says how many proxies in front of the server add to `X-Forwarded-For` (`true` is one, or give a number); the client's address is read that many entries from the end, so a client can't pick its own by sending the header. If your proxy sets a header to the client's address itself, replacing any value the client sent (Cloudflare's `CF-Connecting-IP`, say), name it in `CILICA_CLIENT_IP_HEADER` and it takes precedence.

**More than one node.** Set `VALKEY_URL` on every node and use S3 storage (which is also where the installed web editor lives, so every node serves the same release). Valkey carries live updates between nodes and holds every rate limit, sign-in limits included, so each limit counts once across all nodes.

## Single binary

`bun run build` produces `dist/cilica-server`, a self-contained binary with the migrations and web pages built in. The web editor isn't in it: the server downloads it when you turn it on (see Web editor). It needs only PostgreSQL. Run `cilica-server serve` with the same environment variables.

## Remote tasks

People can have their scheduled tasks run here while their computers are off (plan §12). The server can't read a task: the person's device hands over a task key sealed to the server's **task runner**, and only the runner opens it, one run at a time.

**How a run works.** Nodes with the `tasks` role (included in `all`) start due runs every minute, with up to five minutes of jitter, and run each one as a separate `cilica-task-runner` process. The server writes the job to the process's standard input: the runner's identity (opened from its master-key seal for this job only), the sealed task key, the account's key directory and a job token for this run. The process gets an empty environment, its standard error is dropped, and it prints one JSON line with the outcome. With the job token it reads the person's personal space through `/api/v1/runner/*` and uses the AI gateway as them, so AI use is metered to their account. It reads the task's scope into an in-memory database, runs Cilica's agent propose-only, and prints the result sealed for the person and signed by the runner; then it exits and everything it read is gone. The result waits until one of the person's devices collects it. **Retention:** an uncollected result is dropped after **30 days**, and run metadata (when each run was due, started and finished, its outcome and error code, never content) is kept for **90 days** for the dashboard, then deleted by housekeeping. A run that can't reach the API is retried twice; refusals (the task was turned off or changed, or its key is for another runner key) destroy the task's key. **Run now** on a server-run task (`POST /api/v1/tasks/remote/:id/run`) queues a run straight away that behaves like a scheduled one; while a run of the task is queued or running, neither Run now nor the schedule starts another. When a person's plan stops including remote tasks, their tasks **pause**: no runs and no failures, the key is kept, and they resume by themselves once the plan includes them again. Their devices show the pause and tell the person once.

**Getting the runner.** `cilica-task-runner` is built from the Cilica app's repository (`crates/runner`), so the runner uses the same encryption, notes and agent code as the app.

- **Development:** in the app checkout, `cargo build -p cilica-runner`, then set `CILICA_TASK_RUNNER=/path/to/Cilica/target/debug/cilica-task-runner`.
- **Single binary:** build it with `cargo build --release -p cilica-runner` and put `cilica-task-runner` next to `cilica-server`; it is found there without any setting.
- **Docker:** `docker build --build-context cilica-app=../client .` (or uncomment `additional_contexts` in `compose.yaml`) builds it into the image beside the server.

Without a runner, or without an AI provider, the server doesn't offer remote tasks. `CILICA_RUNNER_API_URL` is where runner processes reach the API (default: this node on loopback); set it when the `tasks` role runs on nodes without the `api` role. The runner makes its key on first start; **Jobs › Remote tasks** in the dashboard (and `/api/manage/v1/remote-tasks`) shows tasks, runs, failures and each runner node's health, switches remote tasks on or off (`CILICA_REMOTE_TASKS`), sets how many run at once per node (`CILICA_REMOTE_TASKS_CONCURRENCY`) and how long a run may take, and can give the runner a new key, after which every task waits for its owner to allow it.
