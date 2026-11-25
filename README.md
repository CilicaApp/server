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

## Self-host with Docker

```bash
cp .env.example .env          # set CILICA_PUBLIC_URL and POSTGRES_PASSWORD
docker compose run --rm server keygen   # paste into CILICA_MASTER_KEY in .env
docker compose up -d
docker compose logs server    # the first start prints a setup link for creating the owner
```

The server listens on 127.0.0.1:8080; put a reverse proxy with TLS (Caddy, nginx) in front of it and set `CILICA_TRUSTED_PROXIES=true`.

## Single binary

`bun run build` produces `dist/cilica-server`, a self-contained binary with the migrations and web pages built in. It needs only PostgreSQL. Run `cilica-server serve` with the same environment variables.
