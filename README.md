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

The server listens on port 8080 and applies database migrations on start.

## Configuration

Settings needed at start-up come from environment variables (see `src/config.ts` and `.env.example`). Everything else is managed in the admin dashboard, and any of those settings can be fixed by an environment variable instead.

`CILICA_MASTER_KEY` protects the server's own secrets (provider keys, email credentials). Keep it safe and back it up: without it those settings can't be read. To rotate it, set the new key as `CILICA_MASTER_KEY` and the old one as `CILICA_MASTER_KEY_PREVIOUS` until the server has re-sealed everything.

## Admin dashboard

The dashboard is built in and served at `/admin`. On a fresh server, the log prints a one-time setup link (`/admin/setup?code=…`) for creating the owner account; `cilica-server setup-code` prints a new one if the log is lost. Admins sign in with a passkey or two-factor, dashboard sign-ins last 12 hours, and destructive actions ask them to confirm it's them again.

- `CILICA_ADMIN_ENABLED=false` turns the dashboard and its API (`/api/admin`) off.
- `CILICA_ADMIN_PORT` serves the dashboard on its own port, bound on `CILICA_HOST`, and removes it from the public port. Keep that port off the internet (Cilica Cloud only reaches it from its internal network). `CILICA_ADMIN_URL` is the address admins open, when it isn't the public host on that port; it must be on the same site as `CILICA_PUBLIC_URL` (the same host or a subdomain) so passkeys work.

The management API (`/api/manage/v1`, OpenAPI document at `/api/manage/v1/openapi.json`) offers every dashboard action to other services and stays on the public port.

## Web editor

Every server can serve Cilica in the browser at `/app` for people whose plan includes the web editor (the `webEditor` feature). It's the desktop app's own interface with a browser backend: notes stay end-to-end encrypted, and a browser unlocks with another device's approval or the recovery key, like a new computer. Signing out wipes the browser's keys and its copy of the notes. Turn it off in the dashboard (Settings › Web editor) or with `CILICA_WEB_EDITOR=false`: `/app` then says so, browsers already signed in stop working, and the capabilities document stops listing it. `/shared/<id>` is kept for shared links.

The web editor is built in the app repository (`bun run build:web` there, into `apps/desktop/dist-web`). The server finds it:

- **In development, or on disk:** set `CILICA_WEB_EDITOR_DIR` to that folder. Rebuild the app (`vite build --mode web --watch` keeps it current) and reload.
- **In the single binary:** `CILICA_WEB_EDITOR_BUILD=../Cilica/apps/desktop/dist-web bun run build` embeds it (or copy the folder to `web-editor/` here first).
- **In the Docker image:** `docker build --build-context web-editor=../Cilica/apps/desktop/dist-web .`

Without a build, `/app` says the web editor isn't installed. The editor's page gets its own strict Content-Security-Policy (same-origin scripts, styles and fonts; WebAssembly; a per-response style nonce; Trusted Types required, through the page's sanitising default policy; no framing), cross-origin isolation, and `no-store`; its hashed assets are cached for a year, so updates roll out on the next load. With S3 storage, the policy also allows the storage endpoint for downloading files.

## Self-host with Docker

```bash
cp .env.example .env          # set CILICA_PUBLIC_URL and POSTGRES_PASSWORD
docker compose run --rm server keygen   # paste into CILICA_MASTER_KEY in .env
docker compose up -d
docker compose logs server    # the first start prints a setup link for creating the owner
```

The server listens on 127.0.0.1:8080; put a reverse proxy with TLS (Caddy, nginx) in front of it and set `CILICA_TRUSTED_PROXIES=true`.

## Single binary

`bun run build` produces `dist/cilica-server`, a self-contained binary with the migrations and web pages built in, and the web editor when its build is given (see Web editor). It needs only PostgreSQL. Run `cilica-server serve` with the same environment variables.
