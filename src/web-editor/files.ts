import { join, resolve, sep } from "node:path";
import { eq } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Database } from "../db/database.ts";
import { webEditorInstall } from "../db/schema/index.ts";
import type { Logger } from "../logger.ts";
import type { BlobStore } from "../storage/blob-store.ts";
import { WebEditorReleases } from "./release.ts";

/** One file of the web editor's build, ready to serve. */
export interface EditorFile {
  body: Blob;
  type: string;
  /** Named by its content hash (Vite's `assets/`), so a copy can be kept forever. */
  immutable: boolean;
}

/** Types of the files a build contains. Anything else is never served. */
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  wasm: "application/wasm",
  svg: "image/svg+xml",
  png: "image/png",
  woff2: "font/woff2",
  woff: "font/woff",
  json: "application/json",
};

/** A path inside the build: segments of safe characters, a known extension, no `..`. */
const SAFE_PATH =
  /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.([a-z0-9]+)$/;

/** The row in `web_editor_install` that names the installed release. */
export const INSTALL_ROW = "current";

/** How long a node serves the release it has before asking the database which one is installed. */
const CHECK_MS = 5_000;

/** How long a node waits before trying again after it couldn't load the installed release. */
const RETRY_MS = 60_000;

/** Where an installed release's archive is kept in blob storage. */
export function archiveKey(sha256: string): string {
  return `web-editor/${sha256}`;
}

/** An installed release, unpacked in memory. */
interface LoadedRelease {
  version: string;
  sha256: string;
  files: Map<string, Blob>;
}

/**
 * The web editor's build: from `CILICA_WEB_EDITOR_DIR` when it's set (development, or a server that
 * can't reach GitHub), otherwise the release `WebEditorUpdates` installed.
 *
 * An installed release lives as one archive in blob storage, named by its SHA-256, and the
 * `web_editor_install` row says which one is current. Every node reads that row at most every
 * `CHECK_MS` and, when it names a different archive, reads it from storage, checks its SHA-256
 * again, unpacks it in memory and swaps it in at once, so a page is never served from half a
 * build. The release it replaced stays for files only (not the document), so a page opened just
 * before the swap still finds its own scripts. Only files with a known type and a plain path are
 * ever served.
 */
export class WebEditorFiles {
  private readonly cache = new Map<string, Promise<EditorFile | null>>();
  /** The installed release this node serves, and the one before it. */
  private release: LoadedRelease | null = null;
  private previous: LoadedRelease | null = null;
  /** When this node next asks the database which release is installed. */
  private nextCheck = 0;
  private checking: Promise<void> | null = null;

  private constructor(
    private readonly source:
      | { kind: "folder"; dir: string }
      | {
          kind: "releases";
          db: Database;
          blobs: BlobStore;
          logger: Logger;
        },
    /** Read the folder again on every request (development), so a rebuild shows on reload. */
    private readonly live: boolean,
  ) {}

  /** The build the configuration points at. */
  static create(
    config: Config,
    parts: { db: Database; blobs: BlobStore; logger: Logger },
  ): WebEditorFiles {
    const dir = config.env.CILICA_WEB_EDITOR_DIR;
    if (dir)
      return new WebEditorFiles(
        { kind: "folder", dir: resolve(dir) },
        config.isDevelopment,
      );
    return new WebEditorFiles({ kind: "releases", ...parts }, false);
  }

  /** Where the build comes from: a folder set by the environment, or installed releases. */
  get kind(): "folder" | "releases" {
    return this.source.kind;
  }

  /** Where the build comes from and which release is served, for the start-up log. */
  async describe(): Promise<{
    source: "folder" | "releases";
    version?: string;
  }> {
    if (this.source.kind === "folder") return { source: "folder" };
    const release = await this.current();
    return release
      ? { source: "releases", version: release.version }
      : { source: "releases" };
  }

  /** The installed release this node serves now, or `null` (none, or a folder). */
  async version(): Promise<string | null> {
    return (await this.current())?.version ?? null;
  }

  /** Whether there's a build to serve: it has its `index.html`. */
  async available(): Promise<boolean> {
    return (await this.get("index.html")) !== null;
  }

  /** Makes the next request ask the database which release is installed (after an install). */
  refresh(): void {
    this.nextCheck = 0;
  }

  /** A file by its path inside the build, or `null`. */
  async get(path: string): Promise<EditorFile | null> {
    if (this.source.kind === "releases") return this.fromRelease(path);
    if (this.live) return this.fromFolder(this.source.dir, path);
    let pending = this.cache.get(path);
    if (!pending) {
      pending = this.fromFolder(this.source.dir, path);
      this.cache.set(path, pending);
      // Keep hits; forget misses so made-up names can't fill the cache
      pending.then((file) => file ?? this.cache.delete(path));
    }
    return pending;
  }

  // ---------- Sources ---------- //

  /** Reads one file from the folder, refusing anything outside it or of an unknown type. */
  private async fromFolder(
    dir: string,
    path: string,
  ): Promise<EditorFile | null> {
    const type = typeOf(path);
    if (!type) return null;
    const full = join(dir, path);
    if (!full.startsWith(dir + sep)) return null;
    const candidate = Bun.file(full);
    if (!(await candidate.exists())) return null;
    return { body: candidate, type, immutable: path.startsWith("assets/") };
  }

  /** One file of the installed release; a hashed file may also come from the one before it. */
  private async fromRelease(path: string): Promise<EditorFile | null> {
    const type = typeOf(path);
    if (!type) return null;
    const release = await this.current();
    const body =
      release?.files.get(path) ??
      (path !== "index.html" ? this.previous?.files.get(path) : undefined);
    if (!body) return null;
    return { body, type, immutable: path.startsWith("assets/") };
  }

  // ---------- The installed release ---------- //

  /** The installed release, asking the database again once `CHECK_MS` has passed. */
  private async current(): Promise<LoadedRelease | null> {
    if (this.source.kind !== "releases") return null;
    if (Date.now() >= this.nextCheck) {
      this.checking ??= this.check().finally(() => {
        this.checking = null;
      });
    }
    if (this.checking) await this.checking;
    return this.release;
  }

  /** Reads which release is installed and, when it changed, loads it and swaps it in. */
  private async check(): Promise<void> {
    if (this.source.kind !== "releases") return;
    const { db, blobs, logger } = this.source;
    this.nextCheck = Date.now() + CHECK_MS;
    try {
      // Which release the cluster has installed
      const [row] = await db.primary
        .select({
          version: webEditorInstall.version,
          sha256: webEditorInstall.sha256,
        })
        .from(webEditorInstall)
        .where(eq(webEditorInstall.id, INSTALL_ROW));
      if (!row?.sha256 || !row.version) {
        this.previous = null;
        this.release = null;
        return;
      }
      if (row.sha256 === this.release?.sha256) return;

      // Load it from storage and check it's exactly what was installed
      const archive = await blobs.read(archiveKey(row.sha256));
      if (WebEditorReleases.sha256(archive) !== row.sha256) {
        throw new Error("the stored archive doesn't match its checksum");
      }
      const files = await WebEditorReleases.contents(archive);

      // Swap it in whole
      this.previous = this.release;
      this.release = { version: row.version, sha256: row.sha256, files };
      logger.info("serving web editor release", { version: row.version });
    } catch (error) {
      // Keep serving what this node has, and try again in a while
      this.nextCheck = Date.now() + RETRY_MS;
      logger.error("couldn't load the installed web editor", { error });
    }
  }
}

/** The type a path is served as, or `undefined` when it must never be served. */
function typeOf(path: string): string | undefined {
  const match = SAFE_PATH.exec(path);
  const type = match ? TYPES[match[1]!] : undefined;
  if (!type || path.split("/").includes("..")) return undefined;
  return type;
}
