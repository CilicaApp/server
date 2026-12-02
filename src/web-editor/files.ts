import { join, resolve, sep } from "node:path";
import type { Config } from "../config.ts";
import { embeddedWebEditor, embeddedWebEditorVersion } from "./embedded.ts";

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

/**
 * The web editor's build: from `CILICA_WEB_EDITOR_DIR` when it's set (development, or a
 * self-hoster with the app's build on disk), otherwise from the binary itself, otherwise none.
 * Only files with a known type and a plain path are ever served.
 */
export class WebEditorFiles {
  private readonly cache = new Map<string, Promise<EditorFile | null>>();

  private constructor(
    private readonly source:
      | { kind: "dir"; dir: string }
      | {
          kind: "embedded";
          files: ReadonlyMap<string, string>;
          version: string | null;
        }
      | { kind: "none" },
    /** Read the folder again on every request (development), so a rebuild shows on reload. */
    private readonly live: boolean,
  ) {}

  /** The build the configuration points at. */
  static fromConfig(config: Config): WebEditorFiles {
    const dir = config.env.CILICA_WEB_EDITOR_DIR;
    if (dir)
      return new WebEditorFiles(
        { kind: "dir", dir: resolve(dir) },
        config.isDevelopment,
      );
    const embedded = embeddedWebEditor();
    if (embedded.size > 0) {
      return new WebEditorFiles(
        {
          kind: "embedded",
          files: embedded,
          version: embeddedWebEditorVersion(),
        },
        false,
      );
    }
    return new WebEditorFiles({ kind: "none" }, false);
  }

  /**
   * Where the build comes from, for the start-up log: `dir`, `embedded` (with the app release it
   * came from, when it was pinned) or `none`.
   */
  describe(): { source: "dir" | "embedded" | "none"; version?: string } {
    if (this.source.kind === "embedded" && this.source.version) {
      return { source: "embedded", version: this.source.version };
    }
    return { source: this.source.kind };
  }

  /** Whether there's a build to serve: it has its `index.html`. */
  async available(): Promise<boolean> {
    return (await this.get("index.html")) !== null;
  }

  /** A file by its path inside the build, or `null`. */
  get(path: string): Promise<EditorFile | null> {
    if (this.live) return this.load(path);
    let pending = this.cache.get(path);
    if (!pending) {
      pending = this.load(path);
      this.cache.set(path, pending);
      // Keep hits; forget misses so made-up names can't fill the cache
      pending.then((file) => file ?? this.cache.delete(path));
    }
    return pending;
  }

  /** Reads one file, refusing anything outside the build or of an unknown type. */
  private async load(path: string): Promise<EditorFile | null> {
    const match = SAFE_PATH.exec(path);
    const type = match ? TYPES[match[1]!] : undefined;
    if (!type || path.split("/").includes("..")) return null;

    // Find it in the folder (never outside it) or among the embedded files
    let file: Blob | null = null;
    if (this.source.kind === "dir") {
      const full = join(this.source.dir, path);
      if (!full.startsWith(this.source.dir + sep)) return null;
      const candidate = Bun.file(full);
      if (await candidate.exists()) file = candidate;
    } else if (this.source.kind === "embedded") {
      const embedded = this.source.files.get(path);
      if (embedded) file = Bun.file(embedded);
    }
    if (!file) return null;
    return { body: file, type, immutable: path.startsWith("assets/") };
  }
}
