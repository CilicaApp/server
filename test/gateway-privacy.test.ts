/**
 * Prompts, replies, audio, transcripts and provider keys must pass through the AI gateway and the
 * transcription relay without reaching a log line or a database row (plan §11, §16).
 */
import { afterAll, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { type SocketData, SocketRouter } from "../src/http/sockets.ts";
import { body, createTestServer } from "./harness.ts";
import { readyAccount } from "./support/accounts.ts";
import {
  fakeAi,
  fakeFileStt,
  fakeStreamingStt,
  wav,
} from "./support/upstreams.ts";

// Capture everything the server writes, at the most verbose level
const lines: string[] = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  lines.push(
    typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
  );
  return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

const server = await createTestServer({ CILICA_LOG_LEVEL: "debug" });
const { services } = server;
const sockets = new SocketRouter(services.realtime, services.transcription);
const listener = Bun.serve<SocketData>({
  port: 0,
  websocket: sockets.handlers,
  fetch(request, bun) {
    return sockets.upgrade(request, bun) ?? server.app.hono.fetch(request, bun);
  },
});
sockets.attach(listener);

// Markers for every kind of sensitive value
const MARKERS = {
  aiKey: "MARKERAIKEY-sk-ant-0001",
  openAiKey: "MARKEROAIKEY-0002",
  sttKey: "MARKERSTTKEY-0003",
  prompt: "MARKERPROMPT0004",
  reply: "MARKERREPLY0005",
  audio: "MARKERAUDIO0006",
  transcript: "MARKERTRANSCRIPT0007",
  fileTranscript: "MARKERFILETEXT0008",
};

const anthropic = fakeAi("anthropic");
const openai = fakeAi("openai");
anthropic.reply = MARKERS.reply;
openai.reply = MARKERS.reply;
const stt = fakeStreamingStt(MARKERS.transcript);
const files = fakeFileStt(MARKERS.fileTranscript, 2);
afterAll(async () => {
  process.stdout.write = write;
  for (const fake of [anthropic, openai, stt, files]) fake.stop();
  for (const provider of (await services.aiProviders.list()).providers)
    await services.aiProviders.deleteProvider(provider.id, SYSTEM);
  for (const provider of await services.transcriptionProviders.list())
    await services.transcriptionProviders.remove(provider.id, SYSTEM);
  await listener.stop(true);
  await services.close();
});

test("no prompt, reply, audio, transcript or key reaches a log line or a database row", async () => {
  // Providers for both AI protocols, with keys
  const claude = await services.aiProviders.createProvider(
    {
      kind: "anthropic",
      name: "Anthropic",
      baseUrl: anthropic.url,
      apiKey: MARKERS.aiKey,
      enabled: true,
    },
    SYSTEM,
  );
  const compat = await services.aiProviders.createProvider(
    {
      kind: "openai_compat",
      name: "Compat",
      baseUrl: `${openai.url}/v1`,
      apiKey: MARKERS.openAiKey,
      enabled: true,
    },
    SYSTEM,
  );
  for (const [id, providerId] of [
    ["pv-claude", claude.id],
    ["pv-compat", compat.id],
  ] as const)
    await services.aiProviders.createModel(
      {
        id,
        providerId,
        upstreamModel: "up",
        displayName: id,
        inputCreditsPerMTok: 1,
        outputCreditsPerMTok: 1,
        contextWindow: null,
        enabled: true,
        sortOrder: 0,
      },
      SYSTEM,
    );
  const me = await readyAccount(server);

  // AI: both protocols, streamed and not, and a refused key
  const prompt = [{ role: "user", content: MARKERS.prompt }];
  for (const stream of [true, false]) {
    const viaAnthropic = await me.api("/ai/anthropic/v1/messages", {
      method: "POST",
      json: { model: "pv-claude", max_tokens: 10, stream, messages: prompt },
    });
    expect(await viaAnthropic.text()).toContain(MARKERS.reply);
    const viaOpenAi = await me.api("/ai/openai/v1/chat/completions", {
      method: "POST",
      json: { model: "pv-compat", stream, messages: prompt },
    });
    expect(await viaOpenAi.text()).toContain(MARKERS.reply);
  }
  anthropic.mode = "refuse";
  await (
    await me.api("/ai/anthropic/v1/messages", {
      method: "POST",
      json: { model: "pv-claude", max_tokens: 10, messages: prompt },
    })
  ).text();
  anthropic.mode = "ok";
  expect(
    anthropic.seen.some((seen) =>
      JSON.stringify(seen.body).includes(MARKERS.prompt),
    ),
  ).toBe(true);

  // Transcription: a live stream
  await services.transcriptionProviders.create(
    {
      kind: "soniox",
      name: "Soniox",
      baseUrl: stt.url,
      apiKey: MARKERS.sttKey,
      enabled: true,
      isDefault: true,
      creditsPerHour: null,
      maxConcurrent: null,
    },
    SYSTEM,
  );
  const { ticket } = await body(
    await me.api("/transcribe/ticket", { method: "POST" }),
  );
  const socket = new WebSocket(
    `ws://localhost:${listener.port}/api/v1/transcribe/stream?ticket=${ticket}`,
  );
  const received: string[] = [];
  socket.addEventListener("message", (event) =>
    received.push(String(event.data)),
  );
  const closed = new Promise((resolve) =>
    socket.addEventListener("close", resolve),
  );
  await new Promise((resolve) => socket.addEventListener("open", resolve));
  socket.send(JSON.stringify({ model: "stt-rt-v6" }));
  socket.send(new TextEncoder().encode(MARKERS.audio));
  for (
    let tries = 0;
    tries < 100 && !received.join().includes(MARKERS.transcript);
    tries++
  )
    await Bun.sleep(20);
  socket.send("");
  await closed;
  expect(received.join()).toContain(MARKERS.transcript);

  // Transcription: a file
  for (const row of await services.transcriptionProviders.list())
    await services.transcriptionProviders.remove(row.id, SYSTEM);
  await services.transcriptionProviders.create(
    {
      kind: "openai",
      name: "OpenAI",
      baseUrl: files.url,
      apiKey: MARKERS.sttKey,
      enabled: true,
      isDefault: true,
      creditsPerHour: null,
      maxConcurrent: null,
    },
    SYSTEM,
  );
  const form = new FormData();
  form.set("file", new Blob([wav(1, MARKERS.audio)]), "audio.wav");
  form.set("prompt", MARKERS.prompt);
  const file = await me.api("/transcribe/file", { method: "POST", body: form });
  expect(await file.text()).toContain(MARKERS.fileTranscript);
  await Bun.sleep(100);

  // Nothing in the logs
  const logged = lines.join("");
  expect(logged.length).toBeGreaterThan(0);
  for (const marker of Object.values(MARKERS))
    expect(logged).not.toContain(marker);

  // Nothing in any table
  const tables = (await services.db.primary.execute(
    `SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public', 'drizzle')`,
  )) as unknown as Array<{ schemaname: string; tablename: string }>;
  expect(tables.length).toBeGreaterThan(10);
  for (const { schemaname, tablename } of tables) {
    const rows = (await services.db.primary.execute(
      `SELECT t::text AS row FROM "${schemaname}"."${tablename}" t`,
    )) as unknown as Array<{ row: string }>;
    const text = rows.map((row) => row.row).join("\n");
    for (const marker of Object.values(MARKERS))
      expect({ table: tablename, leaked: text.includes(marker) }).toEqual({
        table: tablename,
        leaked: false,
      });
  }

  // Usage was still recorded, without content
  expect(
    (await body(await me.api("/me"))).usage.transcriptionSeconds,
  ).toBeGreaterThan(0);
}, 30_000);
