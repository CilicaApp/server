/**
 * Installing the web editor from its GitHub releases and keeping it up to date
 * (`WebEditorUpdates`), against the fake releases in `scripts/fake-web-editor-release.ts`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, like } from "drizzle-orm";
import { FakeWebEditorReleases } from "../scripts/fake-web-editor-release.ts";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { auditEvent, job, webEditorInstall } from "../src/db/schema/index.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { Settings } from "../src/settings/settings.ts";
import { archiveKey, INSTALL_ROW } from "../src/web-editor/files.ts";
import {
  MAX_UNPACKED_BYTES,
  WebEditorReleases,
} from "../src/web-editor/release.ts";
import {
  UPDATE_QUEUE,
  WebEditorUpdates,
  type WebEditorStatus,
} from "../src/web-editor/updates.ts";
import { body, createTestServer } from "./harness.ts";

// Capture what the server logs, for the privacy check
const lines: string[] = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  lines.push(
    typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
  );
  return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

const fake = new FakeWebEditorReleases();
const storage = mkdtempSync(join(tmpdir(), "cilica-web-updates-"));
const server = await createTestServer({
  CILICA_WEB_EDITOR_RELEASES_URL: fake.url,
  CILICA_STORAGE_DIR: storage,
  CILICA_LOG_LEVEL: "info",
});
const { services, request } = server;
const updates = services.webEditorUpdates;
const files = services.webEditor.files;

/** A management API key that can read and change settings. */
let apiKey = "";

/** Calls the management API with the key. */
function manage(path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${apiKey}`);
  return request(`/api/manage/v1${path}`, { ...init, headers });
}

/** Puts the server back to "never installed, turned off". */
async function forget(): Promise<void> {
  await services.db.primary
    .delete(webEditorInstall)
    .where(eq(webEditorInstall.id, INSTALL_ROW));
  await services.db.primary.delete(job).where(eq(job.queue, UPDATE_QUEUE));
  await services.settings.set("webEditor.enabled", false, SYSTEM);
  await services.settings.set("webEditor.autoUpdate", true, SYSTEM);
  rmSync(join(storage, "web-editor"), { recursive: true, force: true });
  files.refresh();
}

/** Turns the web editor on and runs the install the setting queued, as a worker would. */
async function turnOn() {
  await services.settings.set("webEditor.enabled", true, SYSTEM);
  const result = await updates.run("enable");
  await services.db.primary.delete(job).where(eq(job.queue, UPDATE_QUEUE));
  return result;
}

/** The text of a file the server serves from the installed web editor, or `null`. */
async function served(path: string): Promise<string | null> {
  const file = await files.get(path);
  return file ? file.body.text() : null;
}

/** Audit entries about the web editor, newest last. */
async function audited(): Promise<string[]> {
  const rows = await services.db.primary
    .select({ action: auditEvent.action })
    .from(auditEvent)
    .where(like(auditEvent.action, "web_editor.%"))
    .orderBy(auditEvent.id);
  return rows.map((row) => row.action);
}

beforeAll(async () => {
  const account = await services.apiKeys.createServiceAccount(
    { name: "Web editor updates" },
    SYSTEM,
  );
  apiKey = (
    await services.apiKeys.createKey(
      account.id,
      { scopes: ["settings:read", "settings:write"] },
      SYSTEM,
    )
  ).key;
});

beforeEach(async () => {
  fake.version = "0.1.0";
  fake.mode = "ok";
  fake.delayMs = 0;
  fake.assetQuery = "";
  fake.reset();
  await forget();
});

afterAll(async () => {
  process.stdout.write = write;
  await forget();
  fake.stop();
  server.app.pages.stop();
  await services.close();
});

// ---------- Turning it on ---------- //

describe("turning the web editor on", () => {
  test("it's off by default and nothing is downloaded until it's turned on", async () => {
    const status = await updates.status();
    expect(status).toMatchObject({
      source: "releases",
      enabled: false,
      autoUpdate: true,
      installed: null,
      working: null,
    });
    expect(await updates.run("schedule")).toBeNull();
    expect(fake.requests.latest).toBe(0);
    expect(await services.webEditor.serverState()).toBe("off");
  });

  test("turning it on queues one install, however many times it's asked at once", async () => {
    await Promise.all([
      services.settings.set("webEditor.enabled", true, SYSTEM),
      services.settings.set("webEditor.enabled", true, SYSTEM),
      services.settings.set("webEditor.enabled", true, SYSTEM),
    ]);
    const queued = await services.db.primary
      .select()
      .from(job)
      .where(eq(job.queue, UPDATE_QUEUE));
    expect(queued).toHaveLength(1);
    expect(queued[0]!.payload).toEqual({ reason: "enable" });
    expect((await updates.status()).working?.task).toBe("waiting");
  });

  test("the install downloads the latest release, checks it, stores it and serves it", async () => {
    const result = await turnOn();
    expect(result).toMatchObject({
      kind: "install",
      outcome: "installed",
      version: "0.1.0",
    });
    expect(fake.requests.downloads).toEqual(["0.1.0"]);

    // The archive is in blob storage under its SHA-256, and the row names it
    const sha256 = WebEditorReleases.sha256(await fake.archive());
    expect(existsSync(join(storage, archiveKey(sha256)))).toBe(true);
    const status = await updates.status();
    expect(status.installed?.version).toBe("0.1.0");
    expect(status.latestVersion).toBe("0.1.0");
    expect(status.checkedAt).not.toBeNull();
    expect(status.working).toBeNull();
    expect(status.result?.outcome).toBe("installed");

    // It's served, and the server offers it
    expect(await served("index.html")).toContain("Fake web editor 0.1.0");
    expect(await services.webEditor.serverState()).toBe("ready");
    expect(await files.version()).toBe("0.1.0");
    const capabilities = await body(await request("/.well-known/cilica"));
    expect(capabilities.features.webEditor).toBeDefined();
    expect(capabilities.features.passkeyUnlock).toBeDefined();
    expect((await audited()).at(-1)).toBe("web_editor.install");
  });

  test("on a worker, end to end: turned on through the API, installed, then served at /app", async () => {
    // A worker of its own, as `main.ts` registers it
    const queue = new JobQueue(services.db.sql, services.logger);
    const worker = new WebEditorUpdates({
      db: services.db,
      settings: services.settings,
      queue,
      blobs: services.blobStore,
      audit: services.audit,
      files,
      releases: new WebEditorReleases({ api: fake.url }),
      logger: services.logger,
    });
    await worker.registerWorker();
    queue.start();
    try {
      fake.delayMs = 300;
      const on = await manage("/settings/webEditor.enabled", {
        method: "PUT",
        json: { value: true },
      });
      expect(on.status).toBe(204);

      // The dashboard polls until it's done
      let status: WebEditorStatus = await body(await manage("/web-editor"));
      expect(status.enabled).toBe(true);
      expect(status.installed).toBeNull();
      expect(status.working).not.toBeNull();
      const start = Date.now();
      while (status.working || !status.installed) {
        if (Date.now() - start > 10_000) throw new Error("never installed");
        await Bun.sleep(50);
        status = await body(await manage("/web-editor"));
      }
      expect(status.installed?.version).toBe("0.1.0");
      expect(fake.requests.downloads).toEqual(["0.1.0"]);

      // `/app` answers with the release (for a signed-out visitor, by sending them to sign in)
      const asset = (await served("index.html"))!.match(
        /\/app\/(assets\/[^"]+\.css)/,
      )![1]!;
      const file = await request(`/app/${asset}`);
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toContain("text/css");
      expect((await request("/app")).status).toBe(302);
    } finally {
      await queue.stop();
    }
  });
});

// ---------- Failures ---------- //

describe("a failed install turns it back off and says why", () => {
  const cases = [
    { mode: "no-release", says: "has no published release yet" },
    { mode: "missing-asset", says: "doesn't include the web editor" },
    { mode: "no-checksum", says: "doesn't publish a checksum" },
    { mode: "bad-checksum", says: "doesn't match its published checksum" },
    { mode: "download-404", says: "answered 404" },
    { mode: "rate-limited", says: "rate limit" },
    { mode: "not-a-build", says: "no index.html" },
  ] as const;

  for (const { mode, says } of cases) {
    test(mode, async () => {
      fake.mode = mode;
      const result = await turnOn();
      expect(result).toMatchObject({ kind: "install", outcome: "failed" });
      expect(result!.message).toContain(says);

      // Off again, nothing installed or stored, and the reason kept for the dashboard
      const status = await updates.status();
      expect(status.enabled).toBe(false);
      expect(status.installed).toBeNull();
      expect(status.working).toBeNull();
      expect(status.result?.message).toContain(says);
      expect(await services.webEditor.serverState()).toBe("off");
      expect((await audited()).slice(-1)).toEqual([
        "web_editor.install_failed",
      ]);
      const turnedOff = await services.db.primary
        .select({ actorType: auditEvent.actorType, after: auditEvent.after })
        .from(auditEvent)
        .where(
          and(
            eq(auditEvent.action, "setting.update"),
            eq(auditEvent.targetId, "webEditor.enabled"),
          ),
        )
        .orderBy(auditEvent.id);
      expect(turnedOff.at(-1)).toEqual({
        actorType: "system",
        after: { value: false },
      });
    });
  }

  test("a checksum mismatch stores nothing", async () => {
    fake.mode = "bad-checksum";
    await turnOn();
    const sha256 = WebEditorReleases.sha256(await fake.archive());
    expect(existsSync(join(storage, archiveKey(sha256)))).toBe(false);
  });

  test("trying again after a failure installs it", async () => {
    fake.mode = "download-404";
    expect((await turnOn())!.outcome).toBe("failed");
    fake.mode = "ok";
    expect((await turnOn())!.outcome).toBe("installed");
    expect((await updates.status()).enabled).toBe(true);
  });

  test("a checksum published as a .sha256 file is used too", async () => {
    fake.mode = "checksum-file";
    expect((await turnOn())!.outcome).toBe("installed");
  });
});

// ---------- Archive contents ---------- //

describe("what an archive may hold", () => {
  /** A gzipped tar of these files. */
  const tar = (files: Record<string, string | Uint8Array>) =>
    new Bun.Archive(files, { compress: "gzip" }).bytes();

  test("paths that climb out or start at the root are refused", async () => {
    for (const path of ["../evil.js", "assets/../../evil.js", "/etc/evil.js"])
      await expect(
        WebEditorReleases.contents(
          await tar({ "index.html": "<!doctype html>", [path]: "x" }),
        ),
      ).rejects.toThrow("unsafe path");
  });

  test("an archive that unpacks far past a web build (a gzip bomb) is refused", async () => {
    const bomb = await tar({
      "index.html": "<!doctype html>",
      "assets/zero.js": new Uint8Array(MAX_UNPACKED_BYTES + 1024),
    });
    await expect(WebEditorReleases.contents(bomb)).rejects.toThrow(
      "unpacks to more than",
    );
  });
});

// ---------- Updates ---------- //

describe("keeping it up to date", () => {
  test("a newer release is installed and swapped in whole; pages already open keep their files", async () => {
    await turnOn();
    const oldIndex = (await served("index.html"))!;
    const oldAsset = oldIndex.match(/\/app\/(assets\/[^"]+\.css)/)![1]!;
    const oldSha = WebEditorReleases.sha256(await fake.archive());

    fake.version = "0.2.0";
    const result = await updates.run("schedule");
    expect(result).toMatchObject({
      kind: "check",
      outcome: "updated",
      version: "0.2.0",
    });
    expect(await served("index.html")).toContain("Fake web editor 0.2.0");
    expect(await files.version()).toBe("0.2.0");
    // The page that loaded 0.1.0 still finds its stylesheet
    expect(await served(oldAsset)).not.toBeNull();
    // The old archive is gone from storage
    expect(existsSync(join(storage, archiveKey(oldSha)))).toBe(false);
    expect((await audited()).at(-1)).toBe("web_editor.update");
    expect((await updates.status()).installed?.version).toBe("0.2.0");
  });

  test("already up to date: nothing is downloaded", async () => {
    await turnOn();
    fake.reset();
    const result = await updates.run("check");
    expect(result).toMatchObject({
      kind: "check",
      outcome: "up_to_date",
      version: "0.1.0",
    });
    expect(fake.requests.latest).toBe(1);
    expect(fake.requests.downloads).toEqual([]);
  });

  test("an older latest release is never installed over a newer one", async () => {
    fake.version = "0.3.0";
    await turnOn();
    fake.version = "0.2.0";
    expect((await updates.run("check"))!.outcome).toBe("up_to_date");
    expect((await updates.status()).installed?.version).toBe("0.3.0");
  });

  test("with automatic updates off, the schedule doesn't ask GitHub", async () => {
    await turnOn();
    await services.settings.set("webEditor.autoUpdate", false, SYSTEM);
    fake.version = "0.2.0";
    fake.reset();
    expect(await updates.run("schedule")).toBeNull();
    expect(await updates.run("startup")).toBeNull();
    expect(fake.requests.latest).toBe(0);
    expect((await updates.status()).installed?.version).toBe("0.1.0");

    // An admin can still check by hand
    expect((await updates.run("check"))!.outcome).toBe("updated");
  });

  test("a start-up check is skipped right after another; the schedule still runs", async () => {
    await turnOn();
    fake.reset();
    expect(await updates.run("startup")).toBeNull();
    expect(fake.requests.latest).toBe(0);
    expect((await updates.run("schedule"))!.outcome).toBe("up_to_date");
  });

  test("a failed update keeps the installed release and the setting on", async () => {
    await turnOn();
    fake.version = "0.2.0";
    fake.mode = "bad-checksum";
    const result = await updates.run("check");
    expect(result).toMatchObject({ kind: "check", outcome: "failed" });
    const status = await updates.status();
    expect(status.enabled).toBe(true);
    expect(status.installed?.version).toBe("0.1.0");
    expect(status.result?.message).toContain("checksum");
    expect(await served("index.html")).toContain("0.1.0");
    expect((await audited()).at(-1)).toBe("web_editor.update_failed");
  });

  test("two checks at once download once", async () => {
    await turnOn();
    fake.version = "0.2.0";
    fake.delayMs = 200;
    fake.reset();
    const results = await Promise.all([
      updates.run("check"),
      updates.run("check"),
    ]);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(fake.requests.downloads).toEqual(["0.2.0"]);
  });

  test("a lost archive is installed again", async () => {
    await turnOn();
    const sha256 = WebEditorReleases.sha256(await fake.archive());
    await services.blobStore.delete(archiveKey(sha256));
    fake.reset();
    expect((await updates.run("schedule"))!.outcome).toBe("installed");
    expect(fake.requests.downloads).toEqual(["0.1.0"]);
  });
});

// ---------- Through the API ---------- //

describe("the management API", () => {
  test("status and Check for updates now, which is audited", async () => {
    // Off: nothing to check
    const off = await manage("/web-editor/check", { method: "POST" });
    expect(off.status).toBe(409);
    expect((await body(off)).error.code).toBe("web_editor_off");

    // On: the check is queued and audited, and the status says it's waiting for a worker
    await turnOn();
    const check = await manage("/web-editor/check", { method: "POST" });
    expect(check.status).toBe(202);
    expect((await body(check)).working.task).toBe("waiting");
    expect((await audited()).at(-1)).toBe("web_editor.check");

    // Read-only keys can't ask
    const account = await services.apiKeys.createServiceAccount(
      { name: "Reader" },
      SYSTEM,
    );
    const { key } = await services.apiKeys.createKey(
      account.id,
      { scopes: ["settings:read"] },
      SYSTEM,
    );
    const refused = await request("/api/manage/v1/web-editor/check", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
    });
    expect(refused.status).toBe(403);
    const read = await request("/api/manage/v1/web-editor", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(read.status).toBe(200);
    expect((await body(read)).installed.version).toBe("0.1.0");
  });

  test("settings fixed by the environment say so, and a failed install leaves them alone", async () => {
    const locked = new WebEditorUpdates({
      db: services.db,
      settings: new Settings(services.db, services.box, services.audit, {
        CILICA_WEB_EDITOR: "true",
        CILICA_WEB_EDITOR_AUTO_UPDATE: "false",
      }),
      queue: services.queue,
      blobs: services.blobStore,
      audit: services.audit,
      files,
      releases: new WebEditorReleases({ api: fake.url }),
      logger: services.logger,
    });
    const status = await locked.status();
    expect(status).toMatchObject({
      enabled: true,
      enabledLockedBy: "CILICA_WEB_EDITOR",
      autoUpdate: false,
      autoUpdateLockedBy: "CILICA_WEB_EDITOR_AUTO_UPDATE",
    });

    // On by the environment and nothing installed: a start-up install, which fails and stays on
    fake.mode = "no-release";
    expect((await locked.run("startup"))!.outcome).toBe("failed");
    expect((await locked.status()).enabled).toBe(true);
    fake.mode = "ok";
    expect((await locked.run("schedule"))!.outcome).toBe("installed");
  });
});

// ---------- Privacy ---------- //

test("signed download addresses never reach a log line, the audit log or the status", async () => {
  // A mirror whose asset addresses carry a token, as signed downloads do
  const MARKERS = ["MARKERASSETTOKEN0001"];
  fake.assetQuery = `?token=${MARKERS[0]}`;
  const withMirror = new WebEditorUpdates({
    db: services.db,
    settings: services.settings,
    queue: services.queue,
    blobs: services.blobStore,
    audit: services.audit,
    files,
    releases: new WebEditorReleases({ api: fake.url }),
    logger: services.logger,
  });

  // A failed download, then one that works
  await services.settings.set("webEditor.enabled", true, SYSTEM);
  fake.mode = "download-404";
  expect((await withMirror.run("enable"))!.outcome).toBe("failed");
  await services.settings.set("webEditor.enabled", true, SYSTEM);
  fake.mode = "ok";
  expect((await withMirror.run("enable"))!.outcome).toBe("installed");

  const status = JSON.stringify(await withMirror.status());
  const audit = JSON.stringify(
    await services.db.primary
      .select()
      .from(auditEvent)
      .where(like(auditEvent.action, "web_editor.%")),
  );
  for (const marker of MARKERS) {
    expect(lines.join("\n")).not.toContain(marker);
    expect(status).not.toContain(marker);
    expect(audit).not.toContain(marker);
  }
});
