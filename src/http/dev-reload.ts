import { type FSWatcher, watch } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";
import type { AppEnv } from "./app.ts";

// ---------- Script ---------- //

/** Where pages load the reload script from, and where it listens. */
export const DEV_RELOAD_BASE = "/__dev";
const SCRIPT_PATH = `${DEV_RELOAD_BASE}/reload.js`;
const EVENTS_PATH = `${DEV_RELOAD_BASE}/reload`;

/**
 * The script every page loads in development. It reloads the page when the server says its files
 * changed, and once more after the connection comes back (the server restarted or hot-reloaded,
 * so the page may be out of date). Same-origin and external, so the pages' CSPs stay as they are.
 */
const SCRIPT = `(() => {
  let lost = false;
  const events = new EventSource(${JSON.stringify(EVENTS_PATH)});
  events.addEventListener("reload", () => location.reload());
  events.addEventListener("open", () => {
    if (lost) location.reload();
  });
  events.addEventListener("error", () => {
    lost = true;
  });
})();
`;

/** A comment line keeps idle streams open past Bun's idle timeout (10 seconds). */
const HEARTBEAT_MS = 5_000;

/** How often a missing folder is looked for again. */
const RETRY_MS = 2_000;

/** Saves arrive as bursts of file events (and a rebuild as many files); one reload covers them. */
const SETTLE_MS = 150;

// ---------- Watched folders ---------- //

/** A folder whose changes reload the pages. */
export interface WatchedDir {
  dir: string;
  /**
   * Which changed files count, by their path inside `dir`. Without one, any file does. A build
   * folder names the file its build writes last, so pages never reload into a half-written build.
   */
  only?: (path: string) => boolean;
}

/** The instance running in this process, so `bun --hot` replaces it instead of adding another. */
const current = globalThis as { cilicaDevReload?: DevReload };

// ---------- Reloader ---------- //

/**
 * Live reload for development: watches the browser apps' sources (the account pages and the
 * dashboard, which Bun rebuilds on the next load) and the web editor's build folder, and tells
 * every open page to reload through a server-sent event stream. Never created in production.
 */
export class DevReload {
  private readonly watchers: FSWatcher[] = [];
  private readonly streams = new Set<ReadableStreamDefaultController<string>>();
  private readonly retries = new Set<ReturnType<typeof setTimeout>>();
  private settle: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  private constructor(private readonly dirs: readonly WatchedDir[]) {}

  /** Starts watching `dirs`, stopping the instance an earlier hot reload left running. */
  static start(dirs: readonly WatchedDir[]): DevReload {
    current.cilicaDevReload?.stop();
    const reload = new DevReload(dirs);
    reload.watch();
    current.cilicaDevReload = reload;
    return reload;
  }

  /** The script and the event stream. */
  routes(): Hono<AppEnv> {
    const app = new Hono<AppEnv>();
    app.get(SCRIPT_PATH, () => this.script());
    app.get(EVENTS_PATH, () => this.events());
    return app;
  }

  /** `html` with the reload script added to its head. */
  inject(html: string): string {
    return html.replace(
      "</head>",
      `<script src="${SCRIPT_PATH}" defer></script></head>`,
    );
  }

  /** Stops watching and closes every stream; the pages reload once a new instance answers. */
  stop(): void {
    // Stop the watchers, the folders still looked for and any reload still settling
    this.stopped = true;
    for (const watcher of this.watchers) watcher.close();
    this.watchers.length = 0;
    for (const retry of this.retries) clearTimeout(retry);
    this.retries.clear();
    clearTimeout(this.settle);

    // Drop the open pages; they reconnect to whichever instance runs next
    for (const stream of this.streams) {
      try {
        stream.close();
      } catch {
        // Already closed by the browser
      }
    }
    this.streams.clear();
    if (current.cilicaDevReload === this) current.cilicaDevReload = undefined;
  }

  /** Watches every folder, recursively. */
  private watch(): void {
    for (const dir of this.dirs) this.watchDir(dir);
  }

  /**
   * Watches one folder. A folder that isn't there yet (the web editor before its first build), or
   * that goes away, is looked for again until it's there, so the server needn't be restarted.
   */
  private watchDir({ dir, only }: WatchedDir): void {
    if (this.stopped) return;
    const retry = () => {
      const timer = setTimeout(() => {
        this.retries.delete(timer);
        this.watchDir({ dir, only });
      }, RETRY_MS);
      this.retries.add(timer);
    };

    // Reload on changes to the files that count
    try {
      const watcher = watch(
        resolve(dir),
        { recursive: true },
        (_event, file) => {
          const path = file?.toString().split("\\").join("/");
          if (!path || (only && !only(path))) return;
          this.changed();
        },
      );
      watcher.on("error", () => {
        watcher.close();
        retry();
      });
      this.watchers.push(watcher);
    } catch {
      // Not there yet
      retry();
    }
  }

  /** Tells every page to reload once the burst of changes settles. */
  private changed(): void {
    clearTimeout(this.settle);
    this.settle = setTimeout(
      () => this.send("event: reload\ndata: \n\n"),
      SETTLE_MS,
    );
  }

  /** Writes `chunk` to every open stream, forgetting the ones that closed. */
  private send(chunk: string): void {
    for (const stream of this.streams) {
      try {
        stream.enqueue(chunk);
      } catch {
        this.streams.delete(stream);
      }
    }
  }

  /** The reload script, never cached. */
  private script(): Response {
    return new Response(SCRIPT, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  /** An event stream that stays open, with a heartbeat, until the page or this instance goes. */
  private events(): Response {
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let controller: ReadableStreamDefaultController<string> | undefined;
    const body = new ReadableStream<string>({
      start: (stream) => {
        // Register the page and keep its connection alive
        controller = stream;
        this.streams.add(stream);
        stream.enqueue(": connected\n\n");
        heartbeat = setInterval(() => {
          try {
            stream.enqueue(": heartbeat\n\n");
          } catch {
            clearInterval(heartbeat);
          }
        }, HEARTBEAT_MS);
      },
      cancel: () => {
        // The page went away
        clearInterval(heartbeat);
        if (controller) this.streams.delete(controller);
      },
    });
    return new Response(body.pipeThrough(new TextEncoderStream()), {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      },
    });
  }
}
