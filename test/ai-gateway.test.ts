import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { SYSTEM } from "../src/audit/audit-log.ts";
import {
  entitlement,
  plan,
  usageEvent,
  usageThreshold,
} from "../src/db/schema/index.ts";
import { MAX_ACTIVE_REQUESTS } from "../src/ai/gateway.ts";
import { body, createTestServer } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import { estimateInputTokens } from "../src/ai/usage-meter.ts";
import { fakeAi } from "./support/upstreams.ts";

const server = await createTestServer();
const { services } = server;
const db = services.db.primary;

// Fake providers, each behind its own gateway provider and model
const anthropic = fakeAi("anthropic");
const openai = fakeAi("openai");
const flaky = fakeAi("anthropic");
const SERVER_KEY = "sk-ant-server-key-0001";
afterAll(async () => {
  for (const fake of [anthropic, openai, flaky]) fake.stop();
  for (const provider of (await services.aiProviders.list()).providers)
    await services.aiProviders.deleteProvider(provider.id, SYSTEM);
  await services.close();
});

beforeAll(async () => {
  // Anthropic: 1 credit per input token, 2 per output token, so credits are easy to check
  const claude = await services.aiProviders.createProvider(
    {
      kind: "anthropic",
      name: "Anthropic",
      baseUrl: anthropic.url,
      apiKey: SERVER_KEY,
      enabled: true,
    },
    SYSTEM,
  );
  await services.aiProviders.createModel(
    {
      id: "gw-smart",
      providerId: claude.id,
      upstreamModel: "claude-up",
      displayName: "Smart",
      inputCreditsPerMTok: 1_000_000,
      outputCreditsPerMTok: 2_000_000,
      contextWindow: 200_000,
      enabled: true,
      sortOrder: 0,
    },
    SYSTEM,
  );

  // An OpenAI-compatible service without a key, the way a local Ollama runs
  const ollama = await services.aiProviders.createProvider(
    {
      kind: "ollama",
      name: "Ollama",
      baseUrl: `${openai.url}/v1`,
      enabled: true,
    },
    SYSTEM,
  );
  await services.aiProviders.createModel(
    {
      id: "gw-local",
      providerId: ollama.id,
      upstreamModel: "qwen-up",
      displayName: "Local",
      inputCreditsPerMTok: 0,
      outputCreditsPerMTok: 0,
      contextWindow: null,
      enabled: true,
      sortOrder: 1,
    },
    SYSTEM,
  );

  // A provider that's about to go down, for the circuit breaker
  const down = await services.aiProviders.createProvider(
    {
      kind: "anthropic",
      name: "Flaky",
      baseUrl: flaky.url,
      apiKey: SERVER_KEY,
      enabled: true,
    },
    SYSTEM,
  );
  await services.aiProviders.createModel(
    {
      id: "gw-flaky",
      providerId: down.id,
      upstreamModel: "flaky-up",
      displayName: "Flaky",
      inputCreditsPerMTok: 0,
      outputCreditsPerMTok: 0,
      contextWindow: null,
      enabled: true,
      sortOrder: 2,
    },
    SYSTEM,
  );

  // Plans: AI with a small allowance, and none at all
  await db
    .insert(plan)
    .values([
      {
        id: "gw-ai-small",
        name: "Small AI",
        features: { ai: true },
        quotas: { aiCreditsPerMonth: 300 },
      },
      { id: "gw-no-ai", name: "No AI", features: { ai: false } },
    ])
    .onConflictDoNothing();
});

/** Gives an account a plan. */
async function grant(account: ReadyAccount, planId: string) {
  await db.insert(entitlement).values({
    subjectType: "user",
    subjectId: account.userId,
    planId,
    source: "test",
  });
}

/** An Anthropic Messages request through the gateway. */
function messages(account: ReadyAccount, extra: Record<string, unknown> = {}) {
  return account.api("/ai/anthropic/v1/messages", {
    method: "POST",
    headers: { "anthropic-version": "2026-10-21" },
    json: {
      model: "gw-smart",
      max_tokens: 100,
      stream: true,
      messages: [{ role: "user", content: "Hi" }],
      ...extra,
    },
  });
}

/** Usage rows for an account. */
function usage(account: ReadyAccount) {
  return db
    .select()
    .from(usageEvent)
    .where(eq(usageEvent.userId, account.userId));
}

describe("AI gateway", () => {
  test("lists models in its own and each protocol's format", async () => {
    const me = await readyAccount(server);
    const models = await body(await me.api("/ai/models"));
    expect(models.models.map((m: any) => m.id)).toEqual([
      "gw-smart",
      "gw-local",
      "gw-flaky",
    ]);
    const viaAnthropic = await body(await me.api("/ai/anthropic/v1/models"));
    expect(viaAnthropic.data.map((m: any) => m.id)).toEqual([
      "gw-smart",
      "gw-flaky",
    ]);
    const viaOpenAi = await body(await me.api("/ai/openai/v1/models"));
    expect(viaOpenAi.data.map((m: any) => m.id)).toEqual(["gw-local"]);
  });

  test("relays an Anthropic stream with the server's key and meters it", async () => {
    const me = await readyAccount(server);
    const response = await messages(me);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const text = await response.text();
    expect(text).toContain("Hello there");
    expect(text).toContain("message_stop");

    // Upstream saw the upstream model and the server's key, not the person's token
    const seen = anthropic.seen.at(-1)!;
    expect(seen.body.model).toBe("claude-up");
    expect(seen.headers.get("x-api-key")).toBe(SERVER_KEY);
    expect(seen.headers.get("anthropic-version")).toBe("2026-10-21");
    expect(seen.headers.get("authorization")).toBeNull();
    expect(seen.headers.get("x-cilica-device")).toBeNull();

    // 120 input tokens (with cache reads) and 50 output: 120 + 100 credits
    const rows = await usage(me);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      feature: "ai",
      resource: "gw-smart",
      units: 170,
      credits: 220,
    });
  });

  test("accepts the session token as x-api-key, like Anthropic clients send it", async () => {
    const me = await readyAccount(server);
    const response = await server.request("/api/v1/ai/anthropic/v1/messages", {
      method: "POST",
      headers: { "x-api-key": me.token, "x-cilica-device": me.deviceId },
      json: {
        model: "gw-smart",
        max_tokens: 10,
        messages: [{ role: "user", content: "Hi" }],
      },
    });
    expect(response.status).toBe(200);
    expect((await body(response)).content[0].text).toBe("Hello there");
    expect(anthropic.seen.at(-1)!.headers.get("x-api-key")).toBe(SERVER_KEY);

    // A device is still required
    const noDevice = await server.request("/api/v1/ai/anthropic/v1/messages", {
      method: "POST",
      headers: { "x-api-key": me.token },
      json: { model: "gw-smart", max_tokens: 10, messages: [] },
    });
    expect(noDevice.status).toBe(403);
  });

  test("relays an OpenAI stream, asking upstream to include usage", async () => {
    const me = await readyAccount(server);
    const response = await me.api("/ai/openai/v1/chat/completions", {
      method: "POST",
      json: {
        model: "gw-local",
        stream: true,
        messages: [{ role: "user", content: "Hi" }],
      },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("[DONE]");
    const seen = openai.seen.at(-1)!;
    expect(seen.path).toBe("/v1/chat/completions");
    expect(seen.body.model).toBe("qwen-up");
    expect(seen.body.stream_options).toEqual({ include_usage: true });
    expect(seen.headers.get("authorization")).toBeNull();
    const rows = await usage(me);
    expect(rows[0]).toMatchObject({
      resource: "gw-local",
      units: 37,
      credits: 0,
    });
  });

  test("refuses unknown models and models on the other protocol", async () => {
    const me = await readyAccount(server);
    const unknown = await messages(me, { model: "nope" });
    expect(unknown.status).toBe(400);
    expect((await body(unknown)).error.code).toBe("unknown_model");
    const wrong = await me.api("/ai/openai/v1/chat/completions", {
      method: "POST",
      json: { model: "gw-smart", messages: [] },
    });
    expect((await body(wrong)).error.code).toBe("wrong_protocol");
  });

  test("relays tools the app runs, and refuses tools the provider would run", async () => {
    const me = await readyAccount(server);
    const custom = await messages(me, {
      stream: false,
      tools: [
        {
          name: "search_notes",
          description: "Search",
          input_schema: { type: "object" },
        },
      ],
    });
    expect(custom.status).toBe(200);
    await custom.text();
    for (const extra of [
      { tools: [{ type: "web_search_20250305", name: "web_search" }] },
      {
        mcp_servers: [
          { type: "url", url: "https://example.com/mcp", name: "x" },
        ],
      },
    ]) {
      const refused = await messages(me, extra);
      expect(refused.status).toBe(400);
      expect((await body(refused)).error.code).toBe("unsupported_tool");
    }
  });

  test("a stopped reply is metered from what was generated", async () => {
    const me = await readyAccount(server);
    anthropic.mode = "hold";
    anthropic.reply = "x".repeat(400);
    const response = await messages(me);
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    anthropic.mode = "ok";
    anthropic.reply = "Hello there";
    anthropic.release();

    // Input from message_start; output estimated from the 400 characters that arrived
    for (let tries = 0; tries < 50 && (await usage(me)).length === 0; tries++)
      await Bun.sleep(20);
    const [row] = await usage(me);
    expect(row).toMatchObject({ units: 120 + 100, credits: 120 + 200 });
  });

  test("a reply stopped before the provider reports usage is metered from the request", async () => {
    const me = await readyAccount(server);
    anthropic.mode = "quiet";
    const response = await messages(me, {
      system: "s".repeat(40),
      messages: [{ role: "user", content: "x".repeat(400) }],
    });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    anthropic.mode = "ok";
    anthropic.release();

    // 440 characters of prompt, about 110 tokens, and nothing generated
    for (let tries = 0; tries < 50 && (await usage(me)).length === 0; tries++)
      await Bun.sleep(20);
    const [row] = await usage(me);
    expect(row).toMatchObject({ units: 110, credits: 110 });
  });

  test("a plain reply abandoned before it arrives is metered from the request", async () => {
    const me = await readyAccount(server);
    anthropic.mode = "hold";
    const gone = new AbortController();
    const sent = anthropic.seen.length;
    const pending = me.api("/ai/anthropic/v1/messages", {
      method: "POST",
      headers: { "anthropic-version": "2026-10-21" },
      signal: gone.signal,
      json: {
        model: "gw-smart",
        max_tokens: 100,
        messages: [{ role: "user", content: "x".repeat(400) }],
      },
    });
    for (let tries = 0; tries < 50 && anthropic.seen.length === sent; tries++)
      await Bun.sleep(20);
    gone.abort();
    await pending.catch(() => undefined);
    anthropic.mode = "ok";
    anthropic.release();

    for (let tries = 0; tries < 50 && (await usage(me)).length === 0; tries++)
      await Bun.sleep(20);
    const [row] = await usage(me);
    expect(row).toMatchObject({ units: 100, credits: 100 });
  });

  test("the provider refusing the server's key is reported as the admin's problem", async () => {
    const me = await readyAccount(server);
    anthropic.mode = "refuse";
    const response = await messages(me);
    anthropic.mode = "ok";
    expect(response.status).toBe(502);
    const error = (await body(response)).error;
    expect(error.code).toBe("upstream_key_refused");
    expect(error.message).toContain("server's admin");
  });
});

describe("plans, quotas and limits", () => {
  test("a plan without AI is refused with a way forward", async () => {
    const me = await readyAccount(server);
    await grant(me, "gw-no-ai");
    const response = await messages(me);
    expect(response.status).toBe(402);
    const error = (await body(response)).error;
    expect(error.code).toBe("not_included");
    expect(error.message).toContain("Settings › AI");
  });

  test("a reply that crosses the allowance completes; the next one is refused", async () => {
    const me = await readyAccount(server);
    await grant(me, "gw-ai-small");

    // 220 of 300 credits
    expect(await (await messages(me)).text()).toContain("message_stop");

    // Still within the allowance when it starts, so it completes and goes over (440 of 300)
    const crossing = await messages(me);
    expect(crossing.status).toBe(200);
    expect(crossing.headers.get("x-cilica-usage-warning")).toBeNull();
    expect(await crossing.text()).toContain("message_stop");
    const total = (await usage(me)).reduce((sum, row) => sum + row.credits, 0);
    expect(total).toBe(440);

    // The 80% and 100% thresholds were each announced once
    const thresholds = await db
      .select()
      .from(usageThreshold)
      .where(eq(usageThreshold.userId, me.userId));
    expect(thresholds.map((row) => row.percent).sort()).toEqual([100, 80]);

    // Now over: refused, saying when it renews
    const refused = await messages(me);
    expect(refused.status).toBe(402);
    const error = (await body(refused)).error;
    expect(error.code).toBe("quota_exceeded");
    expect(error.message).toContain("renews on 1 ");

    // The person sees their usage
    const account = await body(await me.api("/me"));
    expect(account.usage.aiCredits).toBe(440);
    expect(account.usage.transcriptionSeconds).toBe(0);
    expect(account.usage.period.key).toBe(new Date().toISOString().slice(0, 7));
  });

  test("a reply already streaming finishes even when the account goes over meanwhile", async () => {
    const me = await readyAccount(server);
    await grant(me, "gw-ai-small");
    anthropic.mode = "hold";
    const response = await messages(me);
    expect(response.status).toBe(200);

    // Another device uses up the allowance while this reply is still streaming
    await db.insert(usageEvent).values({
      userId: me.userId,
      feature: "ai",
      resource: "gw-smart",
      units: 1,
      credits: 1000,
    });
    anthropic.release();
    anthropic.mode = "ok";
    expect(await response.text()).toContain("message_stop");
    expect((await messages(me)).status).toBe(402);
  });

  test("near the limit, replies carry a warning the app can show", async () => {
    const me = await readyAccount(server);
    await grant(me, "gw-ai-small");
    await db.insert(usageEvent).values({
      userId: me.userId,
      feature: "ai",
      resource: "gw-smart",
      units: 1,
      credits: 255,
    });
    const response = await messages(me, { stream: false });
    expect(response.headers.get("x-cilica-usage-warning")).toBe("85");
    await response.text();
  });

  test(`at most ${MAX_ACTIVE_REQUESTS} replies run at once per account`, async () => {
    const me = await readyAccount(server);
    anthropic.mode = "hold";
    const running = await Promise.all(
      Array.from({ length: MAX_ACTIVE_REQUESTS }, () => messages(me)),
    );
    for (const response of running) expect(response.status).toBe(200);
    const extra = await messages(me);
    expect(extra.status).toBe(429);
    expect((await body(extra)).error.code).toBe("too_many_active");

    // Finishing them frees the slots
    anthropic.release();
    anthropic.mode = "ok";
    await Promise.all(running.map((response) => response.text()));
    expect((await messages(me)).status).toBe(200);
  });

  test("a provider that keeps failing fails fast for a while", async () => {
    const me = await readyAccount(server);
    flaky.mode = "fail";
    for (let attempt = 0; attempt < 5; attempt++)
      expect((await messages(me, { model: "gw-flaky" })).status).toBe(500);
    const before = flaky.seen.length;
    const fast = await messages(me, { model: "gw-flaky" });
    expect(fast.status).toBe(503);
    expect((await body(fast)).error.message).toContain("Flaky isn't answering");
    expect(flaky.seen.length).toBe(before);
    expect(fast.headers.get("retry-after")).not.toBeNull();
  });

  test("the management API shows an account's usage for a period", async () => {
    const me = await readyAccount(server);
    await messages(me).then((response) => response.text());
    const account = await services.apiKeys.createServiceAccount(
      { name: "Billing" },
      SYSTEM,
    );
    const { key } = await services.apiKeys.createKey(
      account.id,
      { scopes: ["usage:read"] },
      SYSTEM,
    );
    const period = new Date().toISOString().slice(0, 7);
    const read = (query: string) =>
      server.request(`/api/manage/v1/accounts/${me.userId}/usage${query}`, {
        headers: { authorization: `Bearer ${key}` },
      });
    const now = await body(await read(`?period=${period}`));
    expect(now).toMatchObject({
      aiCredits: 220,
      transcriptionSeconds: 0,
      period: { key: period },
    });
    expect(now.storageBytes).toBeGreaterThanOrEqual(0);
    expect((await body(await read("?period=2020-01"))).aiCredits).toBe(0);
    expect((await read("?period=2020-13")).status).toBe(400);
  });
});

describe("input estimate for replies cut off early", () => {
  test.each([
    [
      "a plain message",
      { messages: [{ role: "user", content: "x".repeat(40) }] },
      10,
    ],
    [
      "Anthropic's system blocks, tool calls and results, without images",
      {
        system: [{ type: "text", text: "s".repeat(40) }],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "t".repeat(40) },
              {
                type: "image",
                source: { type: "base64", data: "i".repeat(4000) },
              },
            ],
          },
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "a",
                name: "n",
                input: { q: "q".repeat(32) },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "a",
                content: [{ type: "text", text: "r".repeat(40) }],
              },
            ],
          },
        ],
      },
      40,
    ],
    [
      "tool definitions",
      { tools: [{ name: "n".repeat(30) }], messages: [] }, // 42 characters as JSON
      11,
    ],
    ["nothing at all", {}, 1],
  ] as const)("%s", (_, request, tokens) => {
    expect(estimateInputTokens(request as Record<string, any>)).toBe(tokens);
  });
});
