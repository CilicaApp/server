/**
 * A fake of GitHub's releases for the web editor, so the whole install and update flow can run
 * locally without a real release (and so the tests can drive it).
 *
 *   bun run web-editor:fake [--port 8787] [--version 0.1.0] [--mode ok] [--delay 3]
 *
 * Then point the server at it: `CILICA_WEB_EDITOR_RELEASES_URL=http://localhost:8787` in `.env`,
 * and run `bun run dev` without `CILICA_WEB_EDITOR_DIR`. It answers
 * `GET /repos/CilicaApp/client/releases/latest` like GitHub's API (tag, assets with their
 * `browser_download_url`, `size` and `digest`) and serves a small `cilica-web-<version>.tar.gz` it
 * builds itself: an `index.html` that says which version it is, a hashed stylesheet and an icon.
 *
 * Change it while it runs, with curl (or the page at `/`):
 *
 *   curl -X POST 'localhost:8787/_fake?version=0.2.0'      publish a newer release
 *   curl -X POST 'localhost:8787/_fake?mode=bad-checksum'  make the next install fail
 *   curl -X POST 'localhost:8787/_fake?delay=5'            slow downloads down by 5 seconds
 *
 * Modes (`MODES`): `ok`; `no-release` (404, as for a repository without one); `missing-asset`
 * (a release without the archive); `no-checksum` (no digest and no .sha256 file); `checksum-file`
 * (the checksum only in a `.sha256` asset); `bad-checksum` (the digest of other bytes);
 * `download-404`; `rate-limited` (403); `not-a-build` (an archive without index.html).
 */

/** How the fake answers. */
export const MODES = [
  "ok",
  "no-release",
  "missing-asset",
  "no-checksum",
  "checksum-file",
  "bad-checksum",
  "download-404",
  "rate-limited",
  "not-a-build",
] as const;
export type FakeMode = (typeof MODES)[number];

/** What the fake has received, for tests. */
export interface FakeRequests {
  latest: number;
  downloads: string[];
}

/** A fake GitHub serving web editor releases. */
export class FakeWebEditorReleases {
  version: string;
  mode: FakeMode;
  /** Extra wait before each download answers, to watch the dashboard work. */
  delayMs: number;
  /** Added to every asset address, as a mirror that signs its downloads would (tests). */
  assetQuery = "";
  readonly requests: FakeRequests = { latest: 0, downloads: [] };
  private readonly archives = new Map<string, Uint8Array>();
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(
    options: {
      port?: number;
      version?: string;
      mode?: FakeMode;
      delayMs?: number;
    } = {},
  ) {
    this.version = options.version ?? "0.1.0";
    this.mode = options.mode ?? "ok";
    this.delayMs = options.delayMs ?? 0;
    this.server = Bun.serve({
      port: options.port ?? 0,
      hostname: "127.0.0.1",
      // Bun drops a request after 10 idle seconds by default, which would cut off a long --delay
      idleTimeout: 0,
      fetch: (request) => this.answer(request),
    });
  }

  /** Where the fake listens: the value for `CILICA_WEB_EDITOR_RELEASES_URL`. */
  get url(): string {
    return this.server.url.origin;
  }

  /** Stops listening. */
  stop(): void {
    this.server.stop(true);
  }

  /** Forgets what it received. */
  reset(): void {
    this.requests.latest = 0;
    this.requests.downloads.length = 0;
  }

  /** The archive a version publishes (built once per version), as `tar.gz` bytes. */
  async archive(version = this.version): Promise<Uint8Array> {
    const key = `${version}:${this.mode === "not-a-build"}`;
    const cached = this.archives.get(key);
    if (cached) return cached;
    const css = `body{font:16px/1.5 system-ui;margin:4rem auto;max-width:36rem;padding:0 1rem}`;
    const hash = new Bun.CryptoHasher("sha256")
      .update(version)
      .digest("hex")
      .slice(0, 8);
    const files: Record<string, string> =
      this.mode === "not-a-build"
        ? { "dist-web/index.html": "<!doctype html>" }
        : {
            "index.html": `<!doctype html><html><head><meta charset="utf-8"><title>Cilica (fake ${version})</title><link rel="stylesheet" href="/app/assets/index-${hash}.css"><link rel="icon" href="/app/favicon.svg"></head><body><h1>Fake web editor ${version}</h1><p>Served by the Cilica server from a fake release. The real web editor comes from the app's releases on GitHub.</p></body></html>`,
            [`assets/index-${hash}.css`]: css,
            "favicon.svg":
              '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4"/></svg>',
          };
    const bytes = await new Bun.Archive(files, { compress: "gzip" }).bytes();
    this.archives.set(key, bytes);
    return bytes;
  }

  // ---------- Answers ---------- //

  /** Answers one request like GitHub would, or changes the fake through `/_fake`. */
  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    // Changing the fake while it runs
    if (url.pathname === "/_fake" && request.method === "POST") {
      const version = url.searchParams.get("version");
      const mode = url.searchParams.get("mode");
      const delay = url.searchParams.get("delay");
      if (version) this.version = version.replace(/^v/, "");
      if (mode && (MODES as readonly string[]).includes(mode))
        this.mode = mode as FakeMode;
      if (delay !== null) this.delayMs = Number(delay) * 1000 || 0;
      return Response.json(this.state());
    }
    if (url.pathname === "/" || url.pathname === "/_fake")
      return Response.json(this.state());

    // The latest release
    if (url.pathname === "/repos/CilicaApp/client/releases/latest") {
      this.requests.latest++;
      if (this.mode === "no-release")
        return Response.json({ message: "Not Found" }, { status: 404 });
      if (this.mode === "rate-limited")
        return Response.json(
          { message: "API rate limit exceeded" },
          { status: 403 },
        );
      return Response.json(await this.release(origin));
    }

    // Assets
    const asset = url.pathname.match(
      /^\/CilicaApp\/client\/releases\/download\/v([^/]+)\/(cilica-web-[^/]+\.tar\.gz)(\.sha256)?$/,
    );
    if (asset) {
      const [, version, name, checksum] = asset;
      if (version !== this.version || name !== this.name())
        return new Response("Not Found", { status: 404 });
      const archive = await this.archive(version);
      if (checksum)
        return new Response(`${sha256(archive)}  ${name}\n`, {
          headers: { "content-type": "text/plain" },
        });
      this.requests.downloads.push(version!);
      if (this.delayMs) await Bun.sleep(this.delayMs);
      if (this.mode === "download-404")
        return new Response("Not Found", { status: 404 });
      return new Response(archive, {
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }

  /** The release object, as GitHub's API describes it. */
  private async release(origin: string) {
    const archive = await this.archive();
    const name = this.name();
    const download = `${origin}/CilicaApp/client/releases/download/v${this.version}/${name}${this.assetQuery}`;
    const assets: Array<Record<string, unknown>> = [];
    if (this.mode !== "missing-asset") {
      const digest =
        this.mode === "bad-checksum"
          ? `sha256:${sha256(new TextEncoder().encode("other bytes"))}`
          : this.mode === "no-checksum" || this.mode === "checksum-file"
            ? null
            : `sha256:${sha256(archive)}`;
      assets.push({
        name,
        size: archive.byteLength,
        digest,
        browser_download_url: download,
      });
      if (this.mode === "checksum-file")
        assets.push({
          name: `${name}.sha256`,
          size: 90,
          digest: null,
          browser_download_url: download.replace(name, `${name}.sha256`),
        });
    }
    return {
      tag_name: `v${this.version}`,
      name: `Cilica ${this.version}`,
      draft: false,
      prerelease: false,
      assets,
    };
  }

  /** The archive's name for the current version. */
  private name(): string {
    return `cilica-web-${this.version}.tar.gz`;
  }

  /** What the fake is doing, for `/` and `/_fake`. */
  private state() {
    return {
      version: this.version,
      mode: this.mode,
      delaySeconds: this.delayMs / 1000,
      modes: MODES,
      requests: this.requests,
    };
  }
}

/** The SHA-256 of some bytes, as hex. */
function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

// ---------- Command line ---------- //

if (import.meta.main) {
  // Read --port, --version, --mode and --delay
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const mode = (option("mode") ?? "ok") as FakeMode;
  if (!MODES.includes(mode)) {
    console.error(`--mode must be one of: ${MODES.join(", ")}`);
    process.exit(2);
  }
  const fake = new FakeWebEditorReleases({
    port: Number(option("port") ?? 8787),
    version: option("version") ?? "0.1.0",
    mode,
    delayMs: Number(option("delay") ?? 3) * 1000,
  });
  const base = fake.url.replace("127.0.0.1", "localhost");
  console.log(`Fake web editor releases at ${base}: version ${fake.version}, mode ${fake.mode}, downloads wait ${fake.delayMs / 1000} s.

Point the server at it (in .env, without CILICA_WEB_EDITOR_DIR), then restart it:
  CILICA_WEB_EDITOR_RELEASES_URL=${base}

While it runs:
  curl -X POST '${base}/_fake?version=0.2.0'       publish a newer release
  curl -X POST '${base}/_fake?mode=bad-checksum'   fail the next install (${MODES.join(", ")})
  curl -X POST '${base}/_fake?delay=0'             stop slowing downloads down
  curl ${base}/_fake                               see what it's doing`);
}
