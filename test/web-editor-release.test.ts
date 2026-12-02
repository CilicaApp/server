import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WebEditorRelease,
  type WebEditorLock,
} from "../scripts/web-editor-release.ts";

// ---------- A fake GitHub ---------- //

/** Archives the fake app repository has published, by version. */
const archives = new Map<string, Uint8Array>();
let latest = "v0.11.0";
const requests: Array<{ path: string; authorization: string | null }> = [];

const github = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    requests.push({
      path: pathname,
      authorization: request.headers.get("authorization"),
    });
    if (pathname === "/repos/Benzo-Fury/cilica/releases/latest") {
      return Response.json({ tag_name: latest });
    }
    const download = pathname.match(
      /^\/Benzo-Fury\/cilica\/releases\/download\/v([^/]+)\/cilica-web-([^/]+)\.tar\.gz$/,
    );
    const archive = download && archives.get(download[1]!);
    if (archive && download[1] === download[2]) return new Response(archive);
    return new Response("Not Found", { status: 404 });
  },
});
afterAll(() => github.stop(true));

/** A web editor archive like the app's release job publishes. */
async function archive(files: Record<string, string>): Promise<Uint8Array> {
  return new Bun.Archive(files, { compress: "gzip" }).bytes();
}

const BUILD = {
  "index.html": "<!doctype html><title>Cilica</title>",
  "assets/index-a1b2.js": "console.log('editor')",
  "favicon.svg": "<svg/>",
};

/** The attestations checked, and whether the next one passes. */
let attested: string[] = [];
let attestationPasses = true;

/** A fetcher pointed at the fake GitHub. */
function release(token?: string): WebEditorRelease {
  return new WebEditorRelease({
    api: github.url.origin,
    downloads: github.url.origin,
    token,
    attestation: async (file, repository) => {
      attested.push(repository);
      expect(existsSync(file)).toBe(true);
      if (!attestationPasses) throw new Error("attestation failed");
    },
  });
}

beforeEach(async () => {
  archives.clear();
  archives.set("0.11.0", await archive(BUILD));
  latest = "v0.11.0";
  attested = [];
  attestationPasses = true;
  requests.length = 0;
});

// ---------- Pinning ---------- //

describe("pinning a release", () => {
  test("latest pins the newest release with its hash, after its attestation", async () => {
    const lock = await release().pin("latest");
    expect(lock).toEqual({
      repository: "Benzo-Fury/cilica",
      version: "0.11.0",
      sha256: WebEditorRelease.sha256(archives.get("0.11.0")!),
    });
    expect(attested).toEqual(["Benzo-Fury/cilica"]);
  });

  test("a named version pins that one, with or without its v", async () => {
    archives.set("0.10.0", await archive(BUILD));
    expect((await release().pin("v0.10.0")).version).toBe("0.10.0");
    expect((await release().pin("0.10.0")).version).toBe("0.10.0");
  });

  test("a failed attestation pins nothing", async () => {
    attestationPasses = false;
    await expect(release().pin("latest")).rejects.toThrow("attestation failed");
  });

  test("the attestation can be skipped on purpose", async () => {
    await release().pin("latest", { skipAttestation: true });
    expect(attested).toEqual([]);
  });

  test("a release without the archive says which file is missing", async () => {
    latest = "v0.12.0";
    await expect(release().pin("latest")).rejects.toThrow(
      "cilica-web-0.12.0.tar.gz",
    );
  });

  test("versions that aren't versions are refused before anything is fetched", async () => {
    for (const bad of ["../../evil", "main", "1.2", "1.2.3/x"]) {
      await expect(release().pin(bad)).rejects.toThrow(
        "isn't a release version",
      );
    }
    expect(requests).toEqual([]);
  });

  test("the token goes to GitHub when it's set, and is never in a lock", async () => {
    const lock = await release("ghp_secret").pin("latest");
    expect(requests.every((r) => r.authorization === "Bearer ghp_secret")).toBe(
      true,
    );
    expect(JSON.stringify(lock)).not.toContain("ghp_secret");
  });
});

// ---------- Checking an archive ---------- //

describe("archive contents", () => {
  test("files come out by path, with a leading ./ dropped", async () => {
    const files = await WebEditorRelease.contents(
      await archive({ "./index.html": "<html>", "./assets/a.js": "1" }),
    );
    expect([...files.keys()].sort()).toEqual(["assets/a.js", "index.html"]);
  });

  test("an archive without index.html isn't a build", async () => {
    await expect(
      WebEditorRelease.contents(await archive({ "dist-web/index.html": "x" })),
    ).rejects.toThrow("no index.html");
  });

  test("hidden files and odd names are refused", async () => {
    for (const path of [
      ".env",
      "assets/.hidden.js",
      "a b.js",
      "assets/x?.js",
    ]) {
      await expect(
        WebEditorRelease.contents(
          await archive({ "index.html": "x", [path]: "y" }),
        ),
      ).rejects.toThrow("unsafe path");
    }
  });

  test("something that isn't an archive is refused", async () => {
    await expect(
      WebEditorRelease.contents(new TextEncoder().encode("not a tarball")),
    ).rejects.toThrow();
  });
});

// ---------- Building from the lock ---------- //

describe("unpacking the pinned release", () => {
  let cache: string;
  let lock: WebEditorLock;
  beforeEach(async () => {
    cache = mkdtempSync(join(tmpdir(), "cilica-web-release-"));
    lock = await release().pin("latest");
    requests.length = 0;
  });

  test("unpacks the files, then reuses them without downloading again", async () => {
    const dir = await release().unpack(lock, cache);
    expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(
      BUILD["index.html"],
    );
    expect(readFileSync(join(dir, "assets/index-a1b2.js"), "utf8")).toBe(
      BUILD["assets/index-a1b2.js"],
    );
    expect(requests).toHaveLength(1);

    await release().unpack(lock, cache);
    expect(requests).toHaveLength(1);
  });

  test("an archive that changed since it was pinned is refused and nothing is written", async () => {
    archives.set(
      "0.11.0",
      await archive({ ...BUILD, "index.html": "tampered" }),
    );
    await expect(release().unpack(lock, cache)).rejects.toThrow(
      "doesn't match web-editor.lock.json",
    );
    expect(existsSync(join(cache, "0.11.0"))).toBe(false);
  });

  test("a folder from a different archive is replaced, not reused", async () => {
    await release().unpack(lock, cache);
    const next = await archive({ ...BUILD, "index.html": "new build" });
    archives.set("0.11.0", next);
    const dir = await release().unpack(
      { ...lock, sha256: WebEditorRelease.sha256(next) },
      cache,
    );
    expect(readFileSync(join(dir, "index.html"), "utf8")).toBe("new build");
  });
});

// ---------- The lock file ---------- //

describe("the lock file", () => {
  test("round-trips, and a missing one is null", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cilica-web-lock-"));
    const file = join(dir, "web-editor.lock.json");
    expect(await WebEditorRelease.readLock(file)).toBeNull();

    const lock = await release().pin("latest");
    await WebEditorRelease.writeLock(lock, file);
    expect(await WebEditorRelease.readLock(file)).toEqual(lock);
  });

  test("a damaged lock says how to pin again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cilica-web-lock-"));
    const file = join(dir, "web-editor.lock.json");
    await Bun.write(
      file,
      JSON.stringify({ repository: "x", version: "0.1.0", sha256: "short" }),
    );
    await expect(WebEditorRelease.readLock(file)).rejects.toThrow("pin latest");
  });
});
