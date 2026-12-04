import { afterAll, describe, expect, test } from "bun:test";
import { PAGE_CSP, WebPages } from "../src/web/pages.ts";
import {
  mayOpenWebBuild,
  PAGE_PATHS,
  safeNextPath,
  withNext,
} from "../src/web/paths.ts";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { createTestServer, uniqueEmail } from "./harness.ts";

const { services, app, request } = await createTestServer();
afterAll(async () => {
  app.pages.stop();
  await services.close();
});

describe("account pages", () => {
  test("every page is served with its own CSP and is never cached", async () => {
    for (const path of PAGE_PATHS) {
      const response = await request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toStartWith("text/html");
      expect(response.headers.get("content-security-policy")).toBe(PAGE_CSP);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      // The global headers still apply
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("the CSP forbids framing and anything not from this origin", () => {
    expect(PAGE_CSP).toContain("default-src 'none'");
    expect(PAGE_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(PAGE_CSP).toContain("frame-ancestors 'none'");
    expect(PAGE_CSP).not.toContain("unsafe-inline");
    // WebAssembly may compile (OPAQUE); JavaScript may never be evaluated from text
    expect(PAGE_CSP).not.toContain("'unsafe-eval'");
  });

  test("pages have no inline scripts or styles, and their assets load from this origin", async () => {
    const html = await (await request("/signin")).text();

    // Every <script> and stylesheet points at a file; none carries code of its own
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/<style[\s>]/);
    expect(html).not.toMatch(/\sstyle=/);

    // Those files are served here, from content-hashed names
    const assets = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(
      (match) => match[1]!,
    );
    expect(assets.length).toBeGreaterThan(1);
    for (const asset of assets) {
      const response = await request(asset);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBeString();
    }
  });

  test("outside development, bundled files are cached forever and pages still never are", async () => {
    const pages = new WebPages({ development: false });
    const routes = pages.routes();
    try {
      const page = await routes.request("/device");
      expect(page.headers.get("cache-control")).toBe("no-store");
      const html = await page.text();
      const script = html.match(/<script[^>]*src="(\/[^"]+)"/)?.[1];
      expect(script).toBeString();
      const asset = await routes.request(script!);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(asset.headers.get("content-type")).toStartWith("text/javascript");
    } finally {
      pages.stop();
    }
  });

  test("JSON API errors keep the strict default policy", async () => {
    const response = await request("/api/v1/nothing-here");
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(response.headers.get("content-security-policy")).not.toContain(
      "script-src",
    );
  });

  test("made-up asset names are not found", async () => {
    const response = await request("/chunk-doesnotexist.js");
    expect(response.status).toBe(404);
  });

  test("the server's root sends someone signed out to sign in", async () => {
    // Past first-run setup, which the root leads to while the server has no owner
    await services.accounts.provision(
      { email: uniqueEmail("owner"), name: "Owner", role: "owner" },
      SYSTEM,
    );
    const response = await request("/");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/signin");
  });

  test("the old welcome page is gone", async () => {
    expect(PAGE_PATHS).not.toContain("/welcome" as never);
    expect(safeNextPath("/welcome")).toBeNull();
  });
});

describe("return paths after signing in", () => {
  test("accepts the pages people come back to", () => {
    expect(safeNextPath("/device")).toBe("/device");
    expect(safeNextPath("/device?user_code=ABCD-EFGH")).toBe(
      "/device?user_code=ABCD-EFGH",
    );
    expect(safeNextPath("/app")).toBe("/app");
  });

  test("drops fragments", () => {
    expect(safeNextPath("/app#top")).toBe("/app");
  });

  test("rejects anything that could leave this origin", () => {
    const attempts = [
      "https://evil.example/device",
      "http://evil.example",
      "//evil.example/device",
      "/\\evil.example/device",
      "\\\\evil.example",
      "/\t/evil.example",
      "javascript:alert(1)",
      "data:text/html,hi",
      " /device",
      "device",
      "",
      null,
      undefined,
    ];
    for (const attempt of attempts) expect(safeNextPath(attempt)).toBeNull();
  });

  test("rejects same-origin paths that aren't return pages", () => {
    expect(safeNextPath("/api/auth/sign-out")).toBeNull();
    expect(safeNextPath("/signin")).toBeNull();
    expect(safeNextPath("/signed-in")).toBeNull();
    expect(safeNextPath("/device/../api/auth/sign-out")).toBeNull();
    expect(safeNextPath(`/device?${"a".repeat(600)}`)).toBeNull();
  });

  test("a sign-in hands its unlock secret over wherever it can end in the web build", () => {
    // No next goes to the server's root, which opens the web editor
    expect(mayOpenWebBuild(null)).toBe(true);
    expect(mayOpenWebBuild("/app")).toBe(true);
    expect(mayOpenWebBuild("/unlock?relay=abc")).toBe(true);
    expect(mayOpenWebBuild("/device?user_code=ABCD")).toBe(false);
    expect(mayOpenWebBuild("/desktop-sign-in")).toBe(false);
    expect(mayOpenWebBuild("/start-over")).toBe(false);
  });

  test("withNext only carries safe values", () => {
    expect(withNext("/signin", "/device?user_code=ABCD")).toBe(
      "/signin?next=%2Fdevice%3Fuser_code%3DABCD",
    );
    expect(withNext("/signin", "https://evil.example")).toBe("/signin");
  });
});
