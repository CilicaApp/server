/**
 * Finds, downloads and checks the web editor's releases on GitHub, for `WebEditorUpdates`.
 *
 * Each release of the Cilica app (`CilicaApp/client`) publishes `cilica-web-<version>.tar.gz`: the
 * files of `bun run build:web` (`apps/desktop/dist-web`). The release API gives each asset's
 * SHA-256 (`digest`, which GitHub computes when the asset is uploaded); a release can also publish
 * `cilica-web-<version>.tar.gz.sha256` beside it. An archive is used only when its bytes match that
 * checksum, it's a gzipped tar, every path in it is plain, and it has its `index.html`.
 *
 * `CILICA_WEB_EDITOR_RELEASES_URL` points the API somewhere else (a mirror, or the fake in
 * `scripts/fake-web-editor-release.ts`); downloads follow the asset addresses the API gives.
 */
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

/** Gunzips with a cap on the output (`Bun.gunzipSync` has no such limit). */
const gunzipCapped = promisify(gunzip);

/** The app repository whose releases carry the web editor. */
export const APP_REPOSITORY = "CilicaApp/client";

/** GitHub's API, where releases are found unless the configuration says otherwise. */
export const GITHUB_API = "https://api.github.com";

/** The largest archive the server accepts. The web build is a few MB. */
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

/**
 * The most an archive may unpack to, so a small archive that inflates hugely (a gzip bomb) can't
 * fill every node's memory. The web build unpacks to a few MB.
 */
export const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/** How long asking for the latest release may take. */
const API_TIMEOUT_MS = 20_000;

/** How long downloading the archive may take. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** A release version: semver, without the tag's `v`. */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A file path inside the build: plain segments, no `..`, nothing hidden. */
const SAFE_PATH =
  /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** A SHA-256 as lowercase hex. */
const SHA256 = /^[0-9a-f]{64}$/;

/** The latest release's web editor archive, and how to check it. */
export interface ReleaseArchive {
  version: string;
  /** Where the archive downloads from (the asset's `browser_download_url`). */
  url: string;
  /** The SHA-256 the archive must have, as hex. */
  sha256: string;
  /** Its size in bytes, as the release lists it. */
  size: number;
}

/**
 * Something went wrong finding, downloading or checking a release. The message is written for the
 * admin who sees it in the dashboard: what happened and what to do next. It never holds secrets.
 */
export class ReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseError";
  }
}

/** The parts of GitHub's release object the server reads. */
interface GitHubRelease {
  tag_name?: unknown;
  assets?: Array<{
    name?: unknown;
    browser_download_url?: unknown;
    size?: unknown;
    digest?: unknown;
  }>;
}

/** Finds, downloads and checks the web editor's releases. */
export class WebEditorReleases {
  private readonly api: string;
  private readonly repository: string;

  constructor(
    options: {
      /** The releases API base. Defaults to GitHub's. */
      api?: string;
      repository?: string;
    } = {},
  ) {
    this.api = (options.api ?? GITHUB_API).replace(/\/+$/, "");
    this.repository = options.repository ?? APP_REPOSITORY;
  }

  /** The API's host, for messages that say what the server couldn't reach. */
  get host(): string {
    return new URL(this.api).host;
  }

  // ---------- Finding the latest release ---------- //

  /** The latest published release (not drafts or pre-releases) and its web editor archive. */
  async latest(signal?: AbortSignal): Promise<ReleaseArchive> {
    // Ask the API for the latest release
    const response = await this.fetch(
      `${this.api}/repos/${this.repository}/releases/latest`,
      "application/vnd.github+json",
      API_TIMEOUT_MS,
      signal,
    );
    if (response.status === 404) {
      throw new ReleaseError(
        `${this.repository} has no published release yet, so there's no web editor to install. Try again later.`,
      );
    }
    if (response.status === 403 || response.status === 429) {
      throw new ReleaseError(
        `${this.host} turned the request away (${response.status}), usually because of its rate limit. Wait an hour, then try again.`,
      );
    }
    if (!response.ok) {
      throw new ReleaseError(
        `${this.host} answered ${response.status} when asked for the latest release. Try again in a few minutes.`,
      );
    }
    const release = (await response
      .json()
      .catch(() => null)) as GitHubRelease | null;
    const version = WebEditorReleases.version(String(release?.tag_name ?? ""));

    // Find the archive among its assets
    const name = `cilica-web-${version}.tar.gz`;
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const asset = assets.find((entry) => entry.name === name);
    const url =
      typeof asset?.browser_download_url === "string"
        ? asset.browser_download_url
        : "";
    if (!asset || !/^https?:\/\//.test(url)) {
      throw new ReleaseError(
        `The latest release (${version}) doesn't include the web editor (${name}). Try again later; it may still be uploading.`,
      );
    }
    const size = typeof asset.size === "number" ? asset.size : 0;
    if (size > MAX_ARCHIVE_BYTES) {
      throw new ReleaseError(
        `The web editor ${version} is larger than ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB, so it wasn't installed.`,
      );
    }

    // Its checksum: GitHub's digest of the asset, or a published .sha256 file beside it
    const digest =
      typeof asset.digest === "string" && asset.digest.startsWith("sha256:")
        ? asset.digest.slice("sha256:".length).toLowerCase()
        : await this.publishedChecksum(assets, name, signal);
    if (!digest || !SHA256.test(digest)) {
      throw new ReleaseError(
        `The release ${version} doesn't publish a checksum for ${name}, so it can't be checked and wasn't installed. Try again later.`,
      );
    }
    return { version, url, sha256: digest, size };
  }

  /** The hex digest in `<name>.sha256` among the assets, or `null` when there isn't one. */
  private async publishedChecksum(
    assets: NonNullable<GitHubRelease["assets"]>,
    name: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const file = assets.find((entry) => entry.name === `${name}.sha256`);
    const url =
      typeof file?.browser_download_url === "string"
        ? file.browser_download_url
        : "";
    if (!/^https?:\/\//.test(url)) return null;
    const response = await this.fetch(
      url,
      "application/octet-stream",
      API_TIMEOUT_MS,
      signal,
    );
    if (!response.ok) return null;
    // `sha256sum` writes "<hex>  <file name>"
    const text = (await response.text()).slice(0, 1024);
    return text.trim().split(/\s+/)[0]?.toLowerCase() ?? null;
  }

  /** A version from a tag such as `v0.11.0` or `0.11.0`; throws on anything else. */
  static version(tag: string): string {
    const version = tag.replace(/^v/, "");
    if (!VERSION.test(version)) {
      throw new ReleaseError(
        `The latest release's tag (${JSON.stringify(tag.slice(0, 40))}) isn't a version, so the server can't tell which web editor it holds. Try again later.`,
      );
    }
    return version;
  }

  // ---------- Downloading and checking ---------- //

  /**
   * Downloads a release's archive and returns its bytes once they match its checksum. Stops as
   * soon as more than `MAX_ARCHIVE_BYTES` arrive.
   */
  async download(
    release: ReleaseArchive,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    // Fetch it
    const response = await this.fetch(
      release.url,
      "application/octet-stream",
      DOWNLOAD_TIMEOUT_MS,
      signal,
    );
    if (!response.ok || !response.body) {
      throw new ReleaseError(
        `Couldn't download the web editor ${release.version} (${new URL(release.url).host} answered ${response.status}). Try again in a few minutes.`,
      );
    }

    // Read it, refusing anything far bigger than a web build
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > MAX_ARCHIVE_BYTES) {
          throw new ReleaseError(
            `The web editor ${release.version} is larger than ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB, so it wasn't installed.`,
          );
        }
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      throw new ReleaseError(
        `The download of the web editor ${release.version} stopped before it finished. Check this server's connection, then try again.`,
      );
    }
    const archive = Buffer.concat(chunks);

    // Check it against the published checksum before anything uses it
    const sha256 = WebEditorReleases.sha256(archive);
    if (sha256 !== release.sha256) {
      throw new ReleaseError(
        `The downloaded web editor ${release.version} doesn't match its published checksum, so it wasn't installed. Try again later; if it keeps happening, tell the Cilica team.`,
      );
    }
    return new Uint8Array(archive);
  }

  /**
   * The files of a web editor archive, by path. Throws unless it's a readable `.tar.gz`, every
   * entry has a plain path, and the build has its `index.html` at the top.
   */
  static async contents(archive: Uint8Array): Promise<Map<string, Blob>> {
    let entries: Map<string, Blob>;
    try {
      // Unpack the gzip first, refusing anything that inflates past the cap
      const tar = await gunzipCapped(archive, {
        maxOutputLength: MAX_UNPACKED_BYTES,
      });
      entries = await new Bun.Archive(tar).files();
    } catch (error) {
      if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE")
        throw new ReleaseError(
          `The web editor archive unpacks to more than ${MAX_UNPACKED_BYTES / 1024 / 1024} MB, so it wasn't installed.`,
        );
      throw new ReleaseError(
        "The web editor archive isn't a readable .tar.gz, so it wasn't installed.",
      );
    }
    const files = new Map<string, Blob>();
    for (const [entry, file] of entries) {
      const path = entry.replace(/^\.\//, "");
      if (path.endsWith("/")) continue;
      if (!SAFE_PATH.test(path) || path.split("/").includes("..")) {
        throw new ReleaseError(
          `The web editor archive has a file with an unsafe path (${JSON.stringify(entry.slice(0, 80))}), so it wasn't installed.`,
        );
      }
      files.set(path, file);
    }
    if (!files.has("index.html")) {
      throw new ReleaseError(
        "The web editor archive has no index.html at its top level, so it isn't a web editor build and wasn't installed.",
      );
    }
    return files;
  }

  /** The SHA-256 of some bytes, as hex. */
  static sha256(bytes: Uint8Array): string {
    return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  }

  // ---------- Helpers ---------- //

  /** Fetches with a timeout, turning a failed connection into a message for people. */
  private async fetch(
    url: string,
    accept: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      return await fetch(url, {
        headers: { accept, "user-agent": "cilica-server" },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: "follow",
      });
    } catch {
      const host = URL.canParse(url) ? new URL(url).host : this.host;
      throw new ReleaseError(
        timeout.aborted
          ? `${host} took too long to answer. Check this server can reach it, then try again.`
          : `Couldn't reach ${host}. Check this server can reach it (a firewall or proxy may be in the way), then try again.`,
      );
    }
  }
}
