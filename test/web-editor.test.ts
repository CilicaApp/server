import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEM } from "../src/audit/audit-log.ts";
import {
  entitlementInputSchema,
  planInputSchema,
} from "../src/plans/plan-admin.ts";
import { create, toBinary } from "@bufbuild/protobuf";
import { KIND } from "../src/crypto/envelope.ts";
import { ROLE } from "../src/crypto/signatures.ts";
import {
  BlobUploadSchema,
  SnapshotSchema,
} from "../src/proto/cilica/sync/v1/sync_pb.ts";
import { webEditorCsp } from "../src/web-editor/routes.ts";
import { body, createTestServer, TEST_ORIGIN, uniqueEmail } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import { b64, envelope, random } from "./support/client-keys.ts";
import { registerPassword, signInWithPassword } from "./support/passwords.ts";
import { startRealtime } from "./support/realtime.ts";
import { addMember, PROTOBUF, pushDoc, share } from "./support/sharing.ts";

// A small web editor build, as the app repo's `bun run build:web` writes one
const build = mkdtempSync(join(tmpdir(), "cilica-web-editor-"));
mkdirSync(join(build, "assets"));
writeFileSync(
  join(build, "index.html"),
  '<!doctype html><html><head><script type="module" src="/app/assets/index-a1b2.js"></script></head></html>',
);
writeFileSync(join(build, "assets/index-a1b2.js"), "console.log('editor')");
writeFileSync(
  join(build, "assets/cilica_web_bg-c3d4.wasm"),
  new Uint8Array([0, 97, 115, 109]),
);
writeFileSync(join(build, "favicon.svg"), "<svg/>");
writeFileSync(join(build, "secret.txt"), "not part of the build");

const server = await createTestServer({ CILICA_WEB_EDITOR_DIR: build });
const { services, app, request } = server;
const realtime = startRealtime(server);
afterAll(async () => {
  app.pages.stop();
  await realtime.stop();
  await services.close();
});

/** A signed-in person's session cookie. */
async function signIn(): Promise<{ userId: string; cookie: string }> {
  const email = uniqueEmail("web");
  const password = "correct horse battery";
  const userId = (
    await services.accounts.provision(
      {
        email,
        name: "Web",
        password: (await registerPassword(request, password)).value,
      },
      SYSTEM,
    )
  ).id;
  const response = await signInWithPassword(request, email, password);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return { userId, cookie };
}

/** Gives a person a plan without the web editor. */
async function withoutWebEditor(userId: string): Promise<void> {
  const plan = await services.planAdmin.create(
    planInputSchema.parse({
      id: `no-web-${Bun.randomUUIDv7().slice(-8)}`,
      name: "Sync only",
      features: { sync: true, webEditor: false },
    }),
    SYSTEM,
  );
  await services.planAdmin.grant(
    entitlementInputSchema.parse({
      subjectType: "user",
      subjectId: userId,
      planId: plan.id,
    }),
    SYSTEM,
  );
  services.webEditor.forget(userId);
}

beforeEach(async () => {
  await services.settings.set("webEditor.enabled", true, SYSTEM);
});

describe("the web editor at /app", () => {
  test("someone signed out goes to sign in first, and comes back to /app", async () => {
    const response = await request("/app");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/signin?next=%2Fapp");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("each page gets a different style nonce", async () => {
    const { cookie } = await signIn();
    const nonces = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const csp = (await request("/app", { headers: { cookie } })).headers.get(
        "content-security-policy",
      )!;
      nonces.add(csp.match(/'nonce-([^']+)'/)![1]!);
    }
    expect(nonces.size).toBe(3);
  });

  test("a plan holder gets the editor with strict headers", async () => {
    const { cookie } = await signIn();
    for (const path of ["/app", "/app/notes/anything"]) {
      const response = await request(path, { headers: { cookie } });
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("/app/assets/index-a1b2.js");
      // Each response has its own style nonce, in the page and in the CSP
      const nonce = html.match(
        /<meta name="cilica-style-nonce" content="([^"]+)">/,
      )?.[1];
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{24}$/);
      const csp = response.headers.get("content-security-policy")!;
      expect(csp).toBe(webEditorCsp(services.config, nonce!));
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("cross-origin-opener-policy")).toBe(
        "same-origin",
      );
      expect(response.headers.get("cross-origin-embedder-policy")).toBe(
        "require-corp",
      );
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  test("the CSP allows only this origin, WebAssembly and the realtime socket", () => {
    const csp = webEditorCsp(services.config, "abc");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'self' 'nonce-abc'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("connect-src 'self' ws://localhost:8080");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("require-trusted-types-for 'script'");
    expect(csp).toContain("trusted-types default dompurify");
    expect(csp).not.toContain("allow-duplicates");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).not.toContain("'unsafe-eval'");
  });

  test("build files are served with their types, hashed ones cached for good", async () => {
    const wasm = await request("/app/assets/cilica_web_bg-c3d4.wasm");
    expect(wasm.status).toBe(200);
    expect(wasm.headers.get("content-type")).toBe("application/wasm");
    const script = await request("/app/assets/index-a1b2.js");
    expect(script.headers.get("content-type")).toStartWith("text/javascript");
    // Tests run outside production: assets aren't cached for good there
    expect(script.headers.get("cache-control")).toBe("no-cache");
    expect(
      (await request("/app/favicon.svg")).headers.get("content-type"),
    ).toBe("image/svg+xml");
  });

  test("nothing outside the build, or of another type, is served", async () => {
    for (const path of [
      "/app/secret.txt",
      "/app/assets/..%2F..%2Fetc%2Fpasswd.js",
      "/app/assets/%2e%2e%2fsecret.txt",
      "/app/assets/missing-0000.js",
    ]) {
      const response = await request(path);
      expect([404, 302]).toContain(response.status);
      expect(await response.text()).not.toContain("not part of the build");
    }
  });

  test("the capabilities advertise it while it's on", async () => {
    const on = await body(await request("/.well-known/cilica"));
    expect(on.features.webEditor).toEqual({});
    await services.settings.set("webEditor.enabled", false, SYSTEM);
    const off = await body(await request("/.well-known/cilica"));
    expect(off.features.webEditor).toBeUndefined();
  });
});

describe("when it can't open", () => {
  test("turned off: /app explains, and browsers already registered are stopped", async () => {
    const { cookie } = await signIn();
    await services.settings.set("webEditor.enabled", false, SYSTEM);
    const page = await request("/app", { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain("/app/assets/index-a1b2.js");
    const status = await body(
      await request("/api/v1/web-editor", { headers: { cookie } }),
    );
    expect(status).toEqual({ state: "off", scope: "full", upgradeUrl: null });
  });

  test("without the plan: the operator's upgrade link, and no browser can register", async () => {
    await services.settings.set(
      "links.upgrade",
      "https://billing.example.com/upgrade",
      SYSTEM,
    );
    const { userId, cookie } = await signIn();
    await withoutWebEditor(userId);
    const status = await body(
      await request("/api/v1/web-editor", { headers: { cookie } }),
    );
    expect(status).toEqual({
      state: "no_plan",
      scope: "full",
      upgradeUrl: "https://billing.example.com/upgrade",
    });
    const page = await request("/app", { headers: { cookie } });
    expect(await page.text()).not.toContain("/app/assets/index-a1b2.js");

    // A browser registering itself is refused; a computer still can
    const device = {
      name: "Firefox on macOS",
      signPk: b64(random(32)),
      encPk: b64(random(32)),
      certificate: b64(random(168)),
      certifiedAtMs: Date.now(),
    };
    const web = await request("/api/v1/devices/recovered", {
      method: "POST",
      headers: { cookie },
      json: { ...device, id: Bun.randomUUIDv7(), platform: "web" },
    });
    expect(web.status).toBe(403);
    expect((await body(web)).error.code).toBe("web_editor_unavailable");
    const computer = await request("/api/v1/devices/recovered", {
      method: "POST",
      headers: { cookie },
      json: { ...device, id: Bun.randomUUIDv7(), platform: "macos" },
    });
    expect(computer.status).not.toBe(403);
    await services.settings.set("links.upgrade", "", SYSTEM);
  });

  test("a browser device stops working when the setting goes off, a computer doesn't", async () => {
    const account = await readyAccount(server);
    // Pretend the first device is a browser
    await services.db
      .sql`UPDATE device SET platform = 'web' WHERE id = ${account.deviceId}`;
    expect((await account.api("/spaces")).status).toBe(200);
    await services.settings.set("webEditor.enabled", false, SYSTEM);
    const refused = await account.api("/spaces");
    expect(refused.status).toBe(403);
    expect((await body(refused)).error.code).toBe("web_editor_unavailable");
    await services.db
      .sql`UPDATE device SET platform = 'macos' WHERE id = ${account.deviceId}`;
    expect((await account.api("/spaces")).status).toBe(200);
  });

  test("a server without a build says it isn't installed", async () => {
    const bare = await createTestServer({
      CILICA_PUBLIC_URL: "http://localhost:8081",
    });
    try {
      expect(await bare.services.webEditor.serverState()).toBe("not_installed");

      // The settings list says so, for the dashboard's warning; a server with a build says it's there
      const installed = async (target: typeof server) => {
        const account = await target.services.apiKeys.createServiceAccount(
          { name: "Settings reader" },
          SYSTEM,
        );
        const { key } = await target.services.apiKeys.createKey(
          account.id,
          { scopes: ["settings:read"] },
          SYSTEM,
        );
        const response = await target.request("/api/manage/v1/settings", {
          headers: { authorization: `Bearer ${key}` },
        });
        expect(response.status).toBe(200);
        return (await body(response)).webEditorInstalled;
      };
      expect(await installed(bare)).toBe(false);
      expect(await installed(server)).toBe(true);
      const capabilities = await body(
        await bare.request("/.well-known/cilica"),
      );
      expect(capabilities.features.webEditor).toBeUndefined();
      expect(capabilities.features.passkeyUnlock).toBeUndefined();

      // The passkey page explains instead of opening
      const unlock = await bare.request("/unlock");
      expect(unlock.status).toBe(200);
      expect(await unlock.text()).not.toContain("/app/assets/index-a1b2.js");
    } finally {
      bare.app.pages.stop();
      await bare.services.close();
    }
  });
});

describe("a build in a folder", () => {
  test("is never downloaded or updated: turning it on queues nothing, and checks are refused", async () => {
    await services.settings.set("webEditor.enabled", false, SYSTEM);
    await services.settings.set("webEditor.enabled", true, SYSTEM);
    const queued = await services.db
      .sql`SELECT id FROM job WHERE queue = 'web-editor.sync'`;
    expect(queued).toHaveLength(0);
    expect(await services.webEditorUpdates.run("check")).toBeNull();
    const status = await services.webEditorUpdates.status();
    expect(status).toMatchObject({ source: "folder", installed: null });
    await expect(
      services.webEditorUpdates.checkNow(SYSTEM),
    ).rejects.toMatchObject({ code: "web_editor_folder" });
  });
});

describe("cookie sessions", () => {
  test("changes with a browser's cookie must come from this origin", async () => {
    const { cookie } = await signIn();
    const foreign = await app.hono.fetch(
      new Request(`${TEST_ORIGIN}/api/v1/devices/recovered`, {
        method: "POST",
        headers: {
          cookie,
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    expect(foreign.status).toBe(403);
    const crossSite = await app.hono.fetch(
      new Request(`${TEST_ORIGIN}/api/v1/devices/recovered`, {
        method: "POST",
        headers: {
          cookie,
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    expect(crossSite.status).toBe(403);
    // Reading is fine, and the same origin can change things
    expect((await request("/api/v1/me", { headers: { cookie } })).status).toBe(
      200,
    );
    const same = await request("/api/v1/devices/recovered", {
      method: "POST",
      headers: { cookie },
      json: {},
    });
    expect(same.status).toBe(400);
  });

  test("/app is a place sign-in may send people back to", async () => {
    const { safeNextPath } = await import("../src/web/paths.ts");
    expect(safeNextPath("/app")).toBe("/app");
    expect(safeNextPath("//evil.example/app")).toBeNull();
  });
});

describe("the server's root", () => {
  // Past first-run setup, which the root leads to while the server has no owner
  beforeAll(async () => {
    await services.accounts.provision(
      { email: uniqueEmail("owner"), name: "Owner", role: "owner" },
      SYSTEM,
    );
  });

  test("sends someone who can use the web editor to it", async () => {
    const { cookie } = await signIn();
    const response = await request("/", { headers: { cookie } });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/app");
  });

  test("sends someone whose plan lacks it to the desktop app page", async () => {
    const { userId, cookie } = await signIn();
    await withoutWebEditor(userId);
    const response = await request("/", { headers: { cookie } });
    expect(response.headers.get("location")).toBe("/get-the-app");
  });

  test("sends everyone to the desktop app page while the web editor is off", async () => {
    const { cookie } = await signIn();
    await services.settings.set("webEditor.enabled", false, SYSTEM);
    const response = await request("/", { headers: { cookie } });
    expect(response.headers.get("location")).toBe("/get-the-app");
  });
});

describe("shared notes in the browser", () => {
  test("someone without the plan opens the web editor for what's shared with them", async () => {
    const { userId, cookie } = await signIn();
    await withoutWebEditor(userId);
    expect(
      await body(await request("/api/v1/web-editor", { headers: { cookie } })),
    ).toMatchObject({ state: "no_plan" });

    // Once a note is shared with them, the editor opens, for shared notes only
    const owner = await readyAccount(server);
    const spaceId = Bun.randomUUIDv7();
    await services.db
      .sql`insert into space (id, kind, owner_id) values (${spaceId}, 'shared', ${owner.userId})`;
    await services.db
      .sql`insert into space_member (space_id, user_id, role) values (${spaceId}, ${userId}, 2)`;
    services.webEditor.forget(userId);
    expect(
      await body(await request("/api/v1/web-editor", { headers: { cookie } })),
    ).toEqual({ state: "ready", scope: "shared", upgradeUrl: null });
    const page = await request("/app", { headers: { cookie } });
    expect(await page.text()).toContain("/app/assets/index-a1b2.js");
  });

  test("/shared/<link> opens for anyone, even with the web editor turned off", async () => {
    const id = Bun.randomUUIDv7();
    const open = await request(`/shared/${id}`);
    expect(open.status).toBe(200);
    expect(open.headers.get("content-security-policy")).toContain(
      "require-trusted-types-for 'script'",
    );
    expect(await open.text()).toContain("/app/assets/index-a1b2.js");
    await services.settings.set("webEditor.enabled", false, SYSTEM);
    expect(await (await request(`/shared/${id}`)).text()).toContain(
      "/app/assets/index-a1b2.js",
    );

    // With links turned off, the account pages explain instead
    await services.settings.set("sharing.links", false, SYSTEM);
    expect(await (await request(`/shared/${id}`)).text()).not.toContain(
      "/app/assets/index-a1b2.js",
    );
    await services.settings.set("sharing.links", true, SYSTEM);
  });
});

describe("a browser that opens only what's shared with it", () => {
  /** Makes a device a browser, or a computer again. */
  const platform = (deviceId: string, value: "web" | "macos") =>
    services.db
      .sql`UPDATE device SET platform = ${value} WHERE id = ${deviceId}`;

  /** A refusal's status and code. */
  const refusal = async (response: Response) => ({
    status: response.status,
    code: response.status === 403 ? (await body(response)).error.code : null,
  });
  const SHARED_ONLY = { status: 403, code: "web_editor_shared_only" };

  let owner: ReadyAccount;
  let guest: ReadyAccount;
  let sharedId: string;
  const personalDoc = Bun.randomUUIDv7();
  const personalBlob = Bun.randomUUIDv7();
  const pendingBlob = Bun.randomUUIDv7();

  beforeAll(async () => {
    // Someone without the web editor in their plan, with a note shared with them
    owner = await readyAccount(server);
    guest = await readyAccount(server);
    sharedId = await share(owner);
    await addMember(owner, sharedId, guest, ROLE.editor);
    expect(
      (await pushDoc(guest.api, guest.spaceId, personalDoc, guest.deviceId))
        .status,
    ).toBe(200);
    await services.db
      .sql`INSERT INTO sync_blob (id, space_id, size, status, author_device) VALUES (${personalBlob}, ${guest.spaceId}, 10, 'stored', ${guest.deviceId}), (${pendingBlob}, ${guest.spaceId}, 10, 'pending', ${guest.deviceId})`;
    await withoutWebEditor(guest.userId);
    await platform(guest.deviceId, "web");
    services.webEditor.forget(guest.userId);
  });
  afterAll(async () => {
    await platform(guest.deviceId, "macos");
  });

  test("is refused every route that reaches its personal space, with a reason", async () => {
    expect(await services.webEditor.access(guest.userId)).toEqual({
      state: "ready",
      scope: "shared",
    });
    const sync = (path: string, init?: RequestInit) =>
      guest.api(`/sync${path}`, init);
    const routes: Array<[string, () => Promise<Response> | Response]> = [
      [
        "push",
        () =>
          pushDoc(guest.api, guest.spaceId, Bun.randomUUIDv7(), guest.deviceId),
      ],
      ["changes", () => sync(`/spaces/${guest.spaceId}/changes?since=0`)],
      ["note log", () => sync(`/docs/${personalDoc}?after=0`)],
      [
        "snapshot",
        () =>
          sync(`/docs/${personalDoc}/snapshot`, {
            method: "POST",
            headers: PROTOBUF,
            body: toBinary(
              SnapshotSchema,
              create(SnapshotSchema, {
                seq: 1n,
                envelope: envelope({
                  kind: KIND.snapshot,
                  spaceId: guest.spaceId,
                  epoch: 0,
                  objectId: personalDoc,
                  deviceId: guest.deviceId,
                }),
              }),
            ),
          }),
      ],
      ["note delete", () => sync(`/docs/${personalDoc}`, { method: "DELETE" })],
      [
        "file upload",
        () =>
          sync("/blobs", {
            method: "POST",
            headers: PROTOBUF,
            body: toBinary(
              BlobUploadSchema,
              create(BlobUploadSchema, {
                spaceId: guest.spaceId,
                blobId: Bun.randomUUIDv7(),
                size: 10n,
              }),
            ),
          }),
      ],
      [
        "file confirm",
        () => sync(`/blobs/${pendingBlob}/complete`, { method: "POST" }),
      ],
      ["file download", () => sync(`/blobs/${personalBlob}`)],
      ["key chain", () => guest.api(`/spaces/${guest.spaceId}/chain`)],
      [
        "space rotation",
        () =>
          guest.api(`/spaces/${guest.spaceId}/rotate`, {
            method: "POST",
            json: {},
          }),
      ],
      [
        "account rotation",
        () => guest.api("/keys/rotate", { method: "POST", json: {} }),
      ],
      ["task runner", () => guest.api("/tasks/runner")],
      ["tasks", () => guest.api("/tasks/remote")],
      [
        "task key",
        () =>
          guest.api(`/tasks/remote/${Bun.randomUUIDv7()}`, {
            method: "PUT",
            json: {},
          }),
      ],
    ];
    for (const [name, send] of routes)
      expect({ name, ...(await refusal(await send())) }).toEqual({
        name,
        ...SHARED_ONLY,
      });
    const refused = await body(await guest.api("/tasks/remote"));
    expect(refused.error.message).toContain("Upgrade your plan");

    // The spaces list leaves the personal space's key out
    const spaces = await body(await guest.api("/spaces"));
    expect(
      spaces.spaces.map((row: { spaceId: string }) => row.spaceId),
    ).toEqual([sharedId]);
  });

  test("keeps its account keys and everything shared with it", async () => {
    expect((await guest.api("/keys")).status).toBe(200);
    expect((await guest.api("/keys/handoff")).status).toBe(200);
    expect((await guest.api("/shares")).status).toBe(200);
    expect((await guest.api(`/shares/${sharedId}`)).status).toBe(200);
    expect((await guest.api(`/spaces/${sharedId}/chain`)).status).toBe(200);
    const docId = Bun.randomUUIDv7();
    expect(
      (await pushDoc(guest.api, sharedId, docId, guest.deviceId)).status,
    ).toBe(200);
    expect(
      (await guest.api(`/sync/spaces/${sharedId}/changes?since=0`)).status,
    ).toBe(200);
    expect((await guest.api(`/sync/docs/${docId}?after=0`)).status).toBe(200);
  });

  test("its live connection follows shared notes, never the personal space", async () => {
    const socket = await realtime.connect(guest.api);
    const answer = async (ref: number) =>
      (
        await socket.waitFor(
          (frame) =>
            (frame.message.case === "ack" || frame.message.case === "error") &&
            frame.message.value.ref === ref,
        )
      ).message;
    socket.send({
      ref: 1,
      message: { case: "subscribe", value: { spaceIds: [guest.spaceId] } },
    });
    socket.send({
      ref: 2,
      message: { case: "subscribe", value: { docIds: [personalDoc] } },
    });
    socket.send({
      ref: 3,
      message: {
        case: "append",
        value: {
          docId: personalDoc,
          envelopes: [
            envelope({
              kind: KIND.docUpdate,
              spaceId: guest.spaceId,
              epoch: 0,
              objectId: personalDoc,
              deviceId: guest.deviceId,
            }),
          ],
        },
      },
    });
    socket.send({
      ref: 4,
      message: { case: "subscribe", value: { spaceIds: [sharedId] } },
    });
    for (const ref of [1, 2, 3]) {
      const message = await answer(ref);
      expect(message.case === "error" && message.value.code).toBe(
        "web_editor_shared_only",
      );
    }
    expect((await answer(4)).case).toBe("ack");

    // Checked frame by frame: once the web editor is off, nothing more gets through
    await services.settings.set("webEditor.enabled", false, SYSTEM);
    socket.send({
      ref: 5,
      message: { case: "subscribe", value: { spaceIds: [sharedId] } },
    });
    const off = await answer(5);
    expect(off.case === "error" && off.value.code).toBe(
      "web_editor_unavailable",
    );
    socket.socket.close();
  });

  test("the same account's computer, and a browser whose plan includes the web editor, reach it", async () => {
    // The guest's own computer
    await platform(guest.deviceId, "macos");
    expect(
      (
        await pushDoc(
          guest.api,
          guest.spaceId,
          Bun.randomUUIDv7(),
          guest.deviceId,
        )
      ).status,
    ).toBe(200);
    expect((await guest.api(`/spaces/${guest.spaceId}/chain`)).status).toBe(
      200,
    );
    expect((await guest.api("/tasks/remote")).status).toBe(200);
    await platform(guest.deviceId, "web");

    // A browser with the full web editor
    const full = await readyAccount(server);
    await platform(full.deviceId, "web");
    try {
      expect(await services.webEditor.access(full.userId)).toEqual({
        state: "ready",
        scope: "full",
      });
      expect(
        (
          await pushDoc(
            full.api,
            full.spaceId,
            Bun.randomUUIDv7(),
            full.deviceId,
          )
        ).status,
      ).toBe(200);
      expect(
        (await full.api(`/sync/spaces/${full.spaceId}/changes?since=0`)).status,
      ).toBe(200);
      expect((await full.api(`/spaces/${full.spaceId}/chain`)).status).toBe(
        200,
      );
      expect((await full.api("/tasks/remote")).status).toBe(200);
      const spaces = await body(await full.api("/spaces"));
      expect(
        spaces.spaces.map((row: { spaceId: string }) => row.spaceId),
      ).toEqual([full.spaceId]);
      const socket = await realtime.connect(full.api);
      socket.send({
        ref: 1,
        message: { case: "subscribe", value: { spaceIds: [full.spaceId] } },
      });
      const ack = await socket.waitFor(
        (frame) =>
          frame.message.case === "ack" || frame.message.case === "error",
      );
      expect(ack.message.case).toBe("ack");
      socket.socket.close();
    } finally {
      await platform(full.deviceId, "macos");
    }
  });
});

describe("the passkey page at /unlock", () => {
  test("opens for anyone, even with the web editor off or outside their plan", async () => {
    // Signed out, with the editor's own headers
    const open = await request("/unlock");
    expect(open.status).toBe(200);
    expect(open.headers.get("content-security-policy")).toContain(
      "require-trusted-types-for 'script'",
    );
    expect(open.headers.get("cache-control")).toBe("no-store");
    expect(await open.text()).toContain("/app/assets/index-a1b2.js");

    // With the web editor turned off, and for someone whose plan doesn't include it
    await services.settings.set("webEditor.enabled", false, SYSTEM);
    const { userId, cookie } = await signIn();
    await withoutWebEditor(userId);
    const signedIn = await request("/unlock", { headers: { cookie } });
    expect(await signedIn.text()).toContain("/app/assets/index-a1b2.js");
    const startOver = await request("/start-over", { headers: { cookie } });
    expect(await startOver.text()).toContain("/app/assets/index-a1b2.js");

    // The capabilities offer it on their own, apart from the web editor
    const capabilities = await body(await request("/.well-known/cilica"));
    expect(capabilities.features.passkeyUnlock).toEqual({});
    expect(capabilities.features.webEditor).toBeUndefined();
  });

  test("is a place sign-in may return to", async () => {
    const { safeNextPath } = await import("../src/web/paths.ts");
    expect(safeNextPath("/unlock")).toBe("/unlock");
    expect(safeNextPath("/start-over")).toBe("/start-over");
  });
});
