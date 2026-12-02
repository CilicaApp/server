import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevReload } from "../src/http/dev-reload.ts";

// ---------- Helpers ---------- //

const started: DevReload[] = [];
const dirs: string[] = [];

/** A live reload over `watched`, stopped after the test. */
function start(watched: Parameters<typeof DevReload.start>[0]): DevReload {
  const reload = DevReload.start(watched);
  started.push(reload);
  return reload;
}

/** An empty folder, removed after the test. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cilica-dev-reload-"));
  dirs.push(dir);
  return dir;
}

/** Reads the event stream until `wanted` arrives, or fails after `ms`. */
async function readUntil(
  response: Response,
  wanted: string,
  ms = 3_000,
): Promise<string> {
  const reader = response
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  const timeout = setTimeout(() => reader.cancel(), ms);
  let text = "";
  try {
    while (!text.includes(wanted)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
    }
  } finally {
    clearTimeout(timeout);
    await reader.cancel().catch(() => undefined);
  }
  return text;
}

afterEach(async () => {
  for (const reload of started.splice(0)) reload.stop();
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

// ---------- Live reload ---------- //

describe("live reload", () => {
  test("pages load the script from this origin", async () => {
    const reload = start([]);
    expect(reload.inject("<html><head><title>x</title></head></html>")).toBe(
      '<html><head><title>x</title><script src="/__dev/reload.js" defer></script></head></html>',
    );

    const script = await reload.routes().request("/__dev/reload.js");
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(await script.text()).toContain('new EventSource("/__dev/reload")');
  });

  test("a change in a watched folder tells open pages to reload", async () => {
    const dir = await tempDir();
    const reload = start([{ dir }]);
    const events = await reload.routes().request("/__dev/reload");
    expect(events.headers.get("content-type")).toBe("text/event-stream");

    // Change a file once the watcher is listening
    setTimeout(() => void writeFile(join(dir, "page.tsx"), "changed"), 100);
    expect(await readUntil(events, "event: reload")).toContain("event: reload");
  });

  test("a build folder only reloads once its last file is written", async () => {
    const dir = await tempDir();
    const reload = start([{ dir, only: (path) => path === "index.html" }]);

    // A chunk alone doesn't reload
    const early = await reload.routes().request("/__dev/reload");
    setTimeout(() => void writeFile(join(dir, "chunk.js"), "x"), 100);
    expect(await readUntil(early, "event: reload", 800)).not.toContain(
      "event: reload",
    );

    // index.html does
    const late = await reload.routes().request("/__dev/reload");
    setTimeout(() => void writeFile(join(dir, "index.html"), "x"), 100);
    expect(await readUntil(late, "event: reload")).toContain("event: reload");
  });

  test("a folder made after the server started is picked up", async () => {
    const dir = join(await tempDir(), "dist-web");
    const reload = start([{ dir }]);
    const events = await reload.routes().request("/__dev/reload");

    // The build makes its folder later, then writes into it once it's watched
    setTimeout(async () => {
      await Bun.write(join(dir, "index.html"), "first");
      setTimeout(
        () => void writeFile(join(dir, "index.html"), "second"),
        2_500,
      );
    }, 100);
    expect(await readUntil(events, "event: reload", 6_000)).toContain(
      "event: reload",
    );
  }, 8_000);

  test("a newer instance replaces the old one and closes its pages", async () => {
    const old = start([]);
    const events = await old.routes().request("/__dev/reload");
    start([]);
    // The old stream ends, so the page reconnects to the new instance and reloads
    expect(await readUntil(events, "never sent")).toBe(": connected\n\n");
  });
});
