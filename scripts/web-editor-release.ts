/**
 * Fetches the web editor from the Cilica app's GitHub releases, for `scripts/build.ts`.
 *
 * Each app release publishes `cilica-web-<version>.tar.gz`: the files of `bun run build:web`
 * (`apps/desktop/dist-web`), with a GitHub build attestation. A server release pins one of them in
 * `web-editor.lock.json` (version and SHA-256), committed here, so every build of that commit
 * embeds exactly the same files and the repository records which web editor shipped.
 *
 *   bun scripts/web-editor-release.ts pin [latest | <version>] [--skip-attestation]
 *
 * Pinning checks the archive's attestation with `gh attestation verify` (proof it was built by
 * the app repository's release workflow), then writes the lock. Building from the lock checks the
 * SHA-256 only: the lock, reviewed in this repository, is what's trusted from then on.
 */
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The app repository whose releases carry the web editor. */
export const APP_REPOSITORY = "Benzo-Fury/cilica";

/** Where the pin is kept, at this repository's root. */
export const LOCK_FILE = resolve(import.meta.dir, "..", "web-editor.lock.json");

/** A pinned web editor release. */
export interface WebEditorLock {
  repository: string;
  version: string;
  sha256: string;
}

/** Checks an archive was built by the app repository's release workflow; throws when it wasn't. */
export type AttestationCheck = (
  archive: string,
  repository: string,
) => Promise<void>;

/** A release version: semver, without the tag's `v`. */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A file path inside the build: plain segments, no `..`, nothing hidden. */
const SAFE_PATH =
  /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** Fetches, checks and unpacks web editor releases from GitHub. */
export class WebEditorRelease {
  constructor(
    private readonly options: {
      repository?: string;
      /** GitHub's API, for finding the latest release. */
      api?: string;
      /** Where release assets download from. */
      downloads?: string;
      /** Sent to GitHub when set, for higher rate limits on CI. */
      token?: string;
      attestation?: AttestationCheck;
    } = {},
  ) {}

  /** The repository releases come from. */
  get repository(): string {
    return this.options.repository ?? APP_REPOSITORY;
  }

  // ---------- Finding a release ---------- //

  /** The version of the app's latest published release (not drafts or pre-releases). */
  async latestVersion(): Promise<string> {
    const api = this.options.api ?? "https://api.github.com";
    const response = await fetch(
      `${api}/repos/${this.repository}/releases/latest`,
      { headers: this.headers("application/vnd.github+json") },
    );
    if (!response.ok) {
      throw new Error(
        `Couldn't find the latest release of ${this.repository} (GitHub answered ${response.status}). Check the repository has a published release, or pin a version.`,
      );
    }
    const { tag_name: tag } = (await response.json()) as { tag_name?: string };
    return WebEditorRelease.version(tag ?? "");
  }

  /** A version from `latest`, `v0.11.0` or `0.11.0`; throws on anything else. */
  static version(input: string): string {
    const version = input.replace(/^v/, "");
    if (!VERSION.test(version)) {
      throw new Error(
        `"${input}" isn't a release version. Use one like 0.11.0, or latest.`,
      );
    }
    return version;
  }

  /** Where a release's web editor archive downloads from. */
  archiveUrl(version: string): string {
    const downloads = this.options.downloads ?? "https://github.com";
    return `${downloads}/${this.repository}/releases/download/v${version}/cilica-web-${version}.tar.gz`;
  }

  // ---------- Pinning ---------- //

  /**
   * Pins a release: downloads its archive, checks its attestation and contents, and returns the
   * lock to write. `latest` pins the newest published release.
   */
  async pin(
    wanted: string,
    { skipAttestation = false } = {},
  ): Promise<WebEditorLock> {
    const version =
      wanted === "latest"
        ? await this.latestVersion()
        : WebEditorRelease.version(wanted);
    const archive = await this.download(version);
    await WebEditorRelease.contents(archive);

    // The attestation tool checks a file on disk
    if (!skipAttestation) {
      const dir = join(tmpdir(), `cilica-web-${Bun.randomUUIDv7()}`);
      const file = join(dir, `cilica-web-${version}.tar.gz`);
      await Bun.write(file, archive);
      try {
        await (this.options.attestation ?? ghAttestation)(
          file,
          this.repository,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    return {
      repository: this.repository,
      version,
      sha256: WebEditorRelease.sha256(archive),
    };
  }

  /** Reads the committed lock, or `null` when there isn't one. */
  static async readLock(file = LOCK_FILE): Promise<WebEditorLock | null> {
    if (!existsSync(file)) return null;
    const lock = (await Bun.file(file).json()) as Partial<WebEditorLock>;
    if (
      typeof lock.repository !== "string" ||
      typeof lock.version !== "string" ||
      !/^[0-9a-f]{64}$/.test(lock.sha256 ?? "")
    ) {
      throw new Error(
        `${file} isn't a valid lock. Pin again with \`bun scripts/web-editor-release.ts pin latest\`.`,
      );
    }
    WebEditorRelease.version(lock.version);
    return lock as WebEditorLock;
  }

  /** Writes the lock, formatted like the rest of the repository's JSON. */
  static async writeLock(lock: WebEditorLock, file = LOCK_FILE): Promise<void> {
    await Bun.write(file, `${JSON.stringify(lock, null, 2)}\n`);
  }

  // ---------- Unpacking ---------- //

  /**
   * Unpacks the pinned release into `<cache>/<version>` and returns that folder. A folder already
   * unpacked from the same archive is reused, so repeat builds don't download again.
   */
  async unpack(lock: WebEditorLock, cache: string): Promise<string> {
    const dir = join(cache, lock.version);
    const marker = join(dir, ".sha256");
    if (
      existsSync(marker) &&
      (await Bun.file(marker).text()).trim() === lock.sha256
    ) {
      return dir;
    }

    // Download and check it against the lock before anything is written
    const archive = await this.download(lock.version);
    const sha256 = WebEditorRelease.sha256(archive);
    if (sha256 !== lock.sha256) {
      throw new Error(
        `The web editor ${lock.version} downloaded from ${this.repository} doesn't match web-editor.lock.json (expected ${lock.sha256}, got ${sha256}). Don't build with it: check the release, then pin again.`,
      );
    }
    const files = await WebEditorRelease.contents(archive);

    // Write the files, then the marker last, so a half-written folder is never reused
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    for (const [path, file] of files) await Bun.write(join(dir, path), file);
    await Bun.write(marker, `${sha256}\n`);
    return dir;
  }

  /**
   * The files of a web editor archive, by path. Throws unless every entry has a plain path and
   * the build has its `index.html`.
   */
  static async contents(archive: Uint8Array): Promise<Map<string, Blob>> {
    let entries: Map<string, Blob>;
    try {
      entries = await new Bun.Archive(archive).files();
    } catch {
      throw new Error("The web editor archive isn't a readable .tar.gz.");
    }
    const files = new Map<string, Blob>();
    for (const [entry, file] of entries) {
      const path = entry.replace(/^\.\//, "");
      if (path.endsWith("/")) continue;
      if (!SAFE_PATH.test(path) || path.split("/").includes("..")) {
        throw new Error(
          `The web editor archive has a file with an unsafe path (${JSON.stringify(entry)}), so it wasn't used.`,
        );
      }
      files.set(path, file);
    }
    if (!files.has("index.html")) {
      throw new Error(
        "The web editor archive has no index.html at its top level, so it isn't a web editor build.",
      );
    }
    return files;
  }

  // ---------- Helpers ---------- //

  /** Downloads a release's archive. */
  private async download(version: string): Promise<Uint8Array> {
    const url = this.archiveUrl(version);
    const response = await fetch(url, {
      headers: this.headers("application/octet-stream"),
    });
    if (!response.ok) {
      throw new Error(
        `Couldn't download the web editor ${version} from ${url} (${response.status}). Check the app release ${version} has its cilica-web-${version}.tar.gz.`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Request headers, with the token when there is one. */
  private headers(accept: string): Record<string, string> {
    const headers: Record<string, string> = {
      accept,
      "user-agent": "cilica-server-build",
    };
    if (this.options.token)
      headers.authorization = `Bearer ${this.options.token}`;
    return headers;
  }

  /** The SHA-256 of some bytes, as hex. */
  static sha256(bytes: Uint8Array): string {
    return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  }
}

/** Checks an archive's GitHub build attestation with the `gh` CLI. */
const ghAttestation: AttestationCheck = async (archive, repository) => {
  if (!Bun.which("gh")) {
    throw new Error(
      "Checking the web editor's attestation needs the GitHub CLI (`gh`, signed in). Install it, or pass --skip-attestation if you've checked the release another way.",
    );
  }
  const result =
    await Bun.$`gh attestation verify ${archive} --repo ${repository}`
      .quiet()
      .nothrow();
  if (result.exitCode !== 0) {
    throw new Error(
      `The web editor archive's attestation didn't verify against ${repository}, so it wasn't pinned:\n${result.stderr.toString().trim()}`,
    );
  }
};

// ---------- Command line ---------- //

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [command, wanted = "latest"] = args.filter((a) => !a.startsWith("--"));
  if (command !== "pin") {
    console.error(
      "Usage: bun scripts/web-editor-release.ts pin [latest | <version>] [--skip-attestation]",
    );
    process.exit(1);
  }

  // Pin, printing only the reason when it fails
  const release = new WebEditorRelease({ token: process.env.GITHUB_TOKEN });
  let lock: WebEditorLock;
  try {
    lock = await release.pin(wanted, {
      skipAttestation: args.includes("--skip-attestation"),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  await WebEditorRelease.writeLock(lock);
  console.log(
    `Pinned the web editor ${lock.version} from ${lock.repository} (sha256 ${lock.sha256}) in web-editor.lock.json`,
  );
}
