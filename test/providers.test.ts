import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { body, createTestServer } from "./harness.ts";
import { fakeAi, fakeStreamingStt } from "./support/upstreams.ts";

const server = await createTestServer();
const { services, request } = server;

// Fake providers to test connections against
const anthropic = fakeAi("anthropic");
const soniox = fakeStreamingStt("hi");
afterAll(async () => {
  anthropic.stop();
  soniox.stop();
  await services.close();
});

const AI_KEY = "sk-ant-provider-key-ABCD";
const STT_KEY = "soniox-provider-key-WXYZ";
let key: string;

/** Calls the management API with a settings key. */
function manage(path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${key}`);
  return request(`/api/manage/v1${path}`, { ...init, headers });
}

beforeAll(async () => {
  const account = await services.apiKeys.createServiceAccount(
    { name: "Ops" },
    SYSTEM,
  );
  key = (
    await services.apiKeys.createKey(
      account.id,
      { scopes: ["settings:read", "settings:write"] },
      SYSTEM,
    )
  ).key;
});

describe("AI providers", () => {
  let providerId: string;

  test("an admin adds a provider and a model; the key is sealed and never returned", async () => {
    const created = await manage("/ai/providers", {
      method: "POST",
      json: {
        kind: "anthropic",
        name: "Anthropic",
        baseUrl: anthropic.url,
        apiKey: AI_KEY,
      },
    });
    expect(created.status).toBe(201);
    const provider = await body(created);
    providerId = provider.id;
    expect(provider.hasKey).toBe(true);
    expect(provider.keyLast4).toBe("ABCD");
    expect(JSON.stringify(provider)).not.toContain(AI_KEY);

    const model = await manage("/ai/models", {
      method: "POST",
      json: {
        id: "cilica-smart",
        providerId,
        upstreamModel: "claude-up",
        displayName: "Smart",
        inputCreditsPerMTok: 3,
        outputCreditsPerMTok: 15,
        contextWindow: 200000,
      },
    });
    expect(model.status).toBe(201);

    // Listed without the key, with the protocol each model speaks
    const listed = await body(await manage("/ai/providers"));
    expect(JSON.stringify(listed)).not.toContain(AI_KEY);
    expect(
      listed.models.find((row: any) => row.id === "cilica-smart").protocol,
    ).toBe("anthropic");

    // Stored sealed, never in the clear, and the audit log has no key
    const [row] = await services.db.primary.execute(
      `SELECT api_key FROM ai_provider WHERE id = '${providerId}'`,
    );
    expect(String((row as any).api_key)).toStartWith("cs1.");
    const audit = await services.audit.list({ targetId: providerId });
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(AI_KEY);
  });

  test("the capabilities document lists enabled models", async () => {
    const document = await body(await request("/.well-known/cilica"));
    expect(document.features.ai.details.models).toContainEqual({
      id: "cilica-smart",
      displayName: "Smart",
      protocol: "anthropic",
    });

    // A disabled provider takes its models out of the document
    await manage(`/ai/providers/${providerId}`, {
      method: "PATCH",
      json: { enabled: false },
    });
    const without = await body(await request("/.well-known/cilica"));
    expect(
      (without.features.ai?.details.models ?? []).map((m: any) => m.id),
    ).not.toContain("cilica-smart");
    await manage(`/ai/providers/${providerId}`, {
      method: "PATCH",
      json: { enabled: true },
    });
  });

  test("testing the connection uses the stored key", async () => {
    const result = await body(
      await manage(`/ai/providers/${providerId}/test`, { method: "POST" }),
    );
    expect(result.ok).toBe(true);
    expect(anthropic.seen.at(-1)!.headers.get("x-api-key")).toBe(AI_KEY);

    anthropic.mode = "refuse";
    const refused = await body(
      await manage(`/ai/providers/${providerId}/test`, { method: "POST" }),
    );
    anthropic.mode = "ok";
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("refused the key");
  });

  test("replacing the key needs an Idempotency-Key, and takes effect", async () => {
    expect(
      (
        await manage(`/ai/providers/${providerId}/key`, {
          method: "PUT",
          json: { apiKey: "sk-ant-replacement-key-EFGH" },
        })
      ).status,
    ).toBe(400);
    const replaced = await manage(`/ai/providers/${providerId}/key`, {
      method: "PUT",
      headers: { "idempotency-key": `rotate-${providerId}` },
      json: { apiKey: "sk-ant-replacement-key-EFGH" },
    });
    expect(replaced.status).toBe(204);
    const listed = await body(await manage("/ai/providers"));
    expect(
      listed.providers.find((row: any) => row.id === providerId).keyLast4,
    ).toBe("EFGH");
  });

  test("bad addresses and missing keys are refused with a reason", async () => {
    const noKey = await manage("/ai/providers", {
      method: "POST",
      json: { kind: "anthropic", name: "No key" },
    });
    expect(noKey.status).toBe(400);
    expect((await body(noKey)).error.message).toContain("API key");

    const ftp = await manage("/ai/providers", {
      method: "POST",
      json: {
        kind: "openai_compat",
        name: "Odd",
        baseUrl: "ftp://example.com/v1",
      },
    });
    expect(ftp.status).toBe(400);
    expect((await body(ftp)).error.message).toContain("https://");
  });

  test("deleting a provider removes its models", async () => {
    const deleted = await manage(`/ai/providers/${providerId}`, {
      method: "DELETE",
      headers: { "idempotency-key": `delete-${providerId}` },
    });
    expect(deleted.status).toBe(204);
    const listed = await body(await manage("/ai/providers"));
    expect(listed.models.map((m: any) => m.id)).not.toContain("cilica-smart");
  });
});

describe("transcription providers", () => {
  let providerId: string;

  test("the first provider becomes the default and shows in the capabilities document", async () => {
    const created = await manage("/transcription/providers", {
      method: "POST",
      json: {
        kind: "soniox",
        name: "Soniox",
        baseUrl: soniox.url,
        apiKey: STT_KEY,
      },
    });
    expect(created.status).toBe(201);
    const provider = await body(created);
    providerId = provider.id;
    expect(provider.isDefault).toBe(true);
    expect(provider.transport).toBe("stream");
    expect(JSON.stringify(provider)).not.toContain(STT_KEY);

    const document = await body(await request("/.well-known/cilica"));
    expect(document.features.transcription.details).toEqual({
      provider: "Soniox",
      protocol: "soniox",
      transport: "stream",
      liveSpeakers: true,
    });
  });

  test("testing the connection opens a stream with the stored key", async () => {
    const result = await body(
      await manage(`/transcription/providers/${providerId}/test`, {
        method: "POST",
      }),
    );
    expect(result.ok).toBe(true);
    expect(soniox.connections.at(-1)!.headers.get("authorization")).toBe(
      `Bearer ${STT_KEY}`,
    );
  });

  test("making another provider the default moves it", async () => {
    const other = await body(
      await manage("/transcription/providers", {
        method: "POST",
        json: {
          kind: "openai_compat",
          name: "Local Whisper",
          baseUrl: "http://localhost:9/v1",
          model: "whisper-large",
          isDefault: true,
        },
      }),
    );
    const listed = await body(await manage("/transcription/providers"));
    const defaults = listed.providers.filter((row: any) => row.isDefault);
    expect(defaults.map((row: any) => row.id)).toEqual([other.id]);

    // OpenAI-compatible services need a model
    const incomplete = await manage("/transcription/providers", {
      method: "POST",
      json: {
        kind: "openai_compat",
        name: "No model",
        baseUrl: "http://localhost:9/v1",
      },
    });
    expect(incomplete.status).toBe(400);

    // Clean up so other files see a quiet server
    for (const row of listed.providers)
      await services.transcriptionProviders.remove(row.id, SYSTEM);
  });
});
