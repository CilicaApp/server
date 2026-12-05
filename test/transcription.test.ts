import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import { SYSTEM } from "../src/audit/audit-log.ts";
import {
  entitlement,
  plan,
  session,
  usageEvent,
} from "../src/db/schema/index.ts";
import { type SocketData, SocketRouter } from "../src/http/sockets.ts";
import { MAX_ACTIVE_STREAMS } from "../src/transcription/relay.ts";
import { body, createTestServer } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import { fakeFileStt, fakeStreamingStt, wav } from "./support/upstreams.ts";
import { estimateSeconds } from "../src/transcription/relay.ts";

const server = await createTestServer();
const { services } = server;
const db = services.db.primary;
const SERVER_KEY = "stt-server-key-0001";

// A real listener, wired the way main.ts does it
const sockets = new SocketRouter(services.realtime, services.transcription);
const listener = Bun.serve<SocketData>({
  port: 0,
  websocket: sockets.handlers,
  fetch(request, bun) {
    return sockets.upgrade(request, bun) ?? server.app.hono.fetch(request, bun);
  },
});
sockets.attach(listener);

const stt = fakeStreamingStt("a transcript");
const files = fakeFileStt("a file transcript", 3.2);
afterAll(async () => {
  stt.stop();
  files.stop();
  await listener.stop(true);
  await services.close();
});

beforeAll(async () => {
  await db
    .insert(plan)
    .values([
      {
        id: "tr-small",
        name: "Small",
        features: { transcription: true },
        quotas: { transcriptionSecondsPerMonth: 60 },
      },
      { id: "tr-none", name: "None", features: { transcription: false } },
    ])
    .onConflictDoNothing();
});

// Each test sets up the provider it needs and removes it afterwards
afterEach(async () => {
  for (const row of await services.transcriptionProviders.list())
    await services.transcriptionProviders.remove(row.id, SYSTEM);
});

/** Makes a provider the default. */
async function useProvider(
  kind: "soniox" | "deepgram" | "openai",
  extra: {
    model?: string;
    maxConcurrent?: number;
    creditsPerHour?: number;
  } = {},
) {
  return services.transcriptionProviders.create(
    {
      kind,
      name:
        kind === "soniox"
          ? "Soniox"
          : kind === "deepgram"
            ? "Deepgram"
            : "OpenAI",
      baseUrl: kind === "openai" ? files.url : stt.url,
      apiKey: SERVER_KEY,
      enabled: true,
      isDefault: true,
      model: extra.model,
      creditsPerHour: extra.creditsPerHour ?? null,
      maxConcurrent: extra.maxConcurrent ?? null,
    },
    SYSTEM,
  );
}

/** Opens a stream the way the app's engines do: the ticket where they'd put their key. */
async function openStream(me: ReadyAccount, query = "") {
  const ticket = await me.api("/transcribe/ticket", { method: "POST" });
  expect(ticket.status).toBe(200);
  const issued = await body(ticket);
  const socket = new WebSocket(
    `ws://localhost:${listener.port}/api/v1/transcribe/stream${query}`,
    { headers: { authorization: `Bearer ${issued.ticket}` } },
  );
  const received: string[] = [];
  socket.addEventListener("message", (event) =>
    received.push(String(event.data)),
  );
  const closed = new Promise<CloseEvent>((resolve) =>
    socket.addEventListener("close", resolve),
  );
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve);
    socket.addEventListener("error", reject);
  });
  const waitFor = async (match: (text: string) => boolean) => {
    for (let tries = 0; tries < 100; tries++) {
      if (received.some(match)) return;
      await Bun.sleep(20);
    }
    throw new Error("message never arrived");
  };
  return { socket, issued, received, closed, waitFor };
}

/** Transcription usage rows for an account, waiting briefly for the stream's to land. */
async function usage(me: ReadyAccount) {
  for (let tries = 0; tries < 50; tries++) {
    const rows = await db
      .select()
      .from(usageEvent)
      .where(eq(usageEvent.userId, me.userId));
    if (rows.length > 0) return rows;
    await Bun.sleep(20);
  }
  return [];
}

describe("live streams", () => {
  test("relays a Soniox stream with the server's key and meters its seconds", async () => {
    const provider = await useProvider("soniox", {
      model: "stt-rt-pinned",
      creditsPerHour: 3600,
    });
    const me = await readyAccount(server);
    const stream = await openStream(me);
    expect(stream.issued.protocol).toBe("soniox");
    expect(stream.issued.provider).toEqual({
      name: "Soniox",
      model: "stt-rt-pinned",
    });

    // The provider's greeting, sent before the client was joined, still arrives
    await stream.waitFor((text) => text.includes("hello"));

    // Settings (with a key the client made up), audio, then the end of audio
    stream.socket.send(
      JSON.stringify({
        api_key: "client-made-up",
        model: "stt-rt-v6",
        sample_rate: 16000,
      }),
    );
    stream.socket.send(new Uint8Array(3200));
    await stream.waitFor((text) => text.includes("a transcript"));
    stream.socket.send("");
    await stream.waitFor((text) => text.includes("finished"));
    const closed = await stream.closed;
    expect(closed.code).toBe(1000);

    // The provider saw the server's key in both places, and the admin's model
    const connection = stt.connections.at(-1)!;
    expect(connection.headers.get("authorization")).toBe(
      `Bearer ${SERVER_KEY}`,
    );
    const config = JSON.parse(stt.texts.at(-2)!);
    expect(config).toEqual({
      api_key: SERVER_KEY,
      model: "stt-rt-pinned",
      sample_rate: 16000,
    });

    // At least a second, charged at one credit per second
    const [row] = await usage(me);
    expect(row).toMatchObject({
      feature: "transcription",
      resource: provider.id,
    });
    expect(row!.units).toBeGreaterThanOrEqual(1);
    expect(row!.credits).toBe(row!.units);
  });

  test("passes only the provider's own query parameters, with its key in its header", async () => {
    await useProvider("deepgram", { model: "nova-pinned" });
    const me = await readyAccount(server);
    const stream = await openStream(
      me,
      "?model=nova-3&language=en&callback=https://elsewhere.example/hook&interim_results=true",
    );
    await stream.waitFor((text) => text.includes("hello"));
    stream.socket.close();
    await stream.closed;
    const connection = stt.connections.at(-1)!;
    expect(connection.headers.get("authorization")).toBe(`Token ${SERVER_KEY}`);
    expect(Object.fromEntries(connection.query)).toEqual({
      model: "nova-pinned",
      language: "en",
      interim_results: "true",
    });
  });

  test(`at most ${MAX_ACTIVE_STREAMS} streams per account, and a provider cap below that`, async () => {
    await useProvider("soniox");
    const me = await readyAccount(server);
    const open = [];
    for (let index = 0; index < MAX_ACTIVE_STREAMS; index++)
      open.push(await openStream(me));

    // A further stream is refused before it upgrades, with a readable reason
    const { ticket } = await body(
      await me.api("/transcribe/ticket", { method: "POST" }),
    );
    const refused = await fetch(
      `http://localhost:${listener.port}/api/v1/transcribe/stream`,
      {
        headers: {
          authorization: `Bearer ${ticket}`,
          upgrade: "websocket",
          connection: "upgrade",
        },
      },
    );
    expect(refused.status).toBe(429);
    expect((await body(refused)).error.code).toBe("too_many_active");
    for (const stream of open) {
      stream.socket.close();
      await stream.closed;
    }
  });

  test("the provider cap keeps the server below the provider's limit", async () => {
    await useProvider("soniox", { maxConcurrent: 1 });
    const first = await openStream(await readyAccount(server));
    const other = await readyAccount(server);
    const { ticket } = await body(
      await other.api("/transcribe/ticket", { method: "POST" }),
    );
    const busy = await fetch(
      `http://localhost:${listener.port}/api/v1/transcribe/stream?ticket=${ticket}`,
      {
        headers: { upgrade: "websocket", connection: "upgrade" },
      },
    );
    expect(busy.status).toBe(503);
    expect((await body(busy)).error.code).toBe("server_busy");
    first.socket.close();
    await first.closed;
  });

  test("forged tickets, plans without transcription and used-up allowances are refused", async () => {
    await useProvider("soniox");
    const forged = await fetch(
      `http://localhost:${listener.port}/api/v1/transcribe/stream?ticket=forged.ticket`,
    );
    expect(forged.status).toBe(401);

    const without = await readyAccount(server);
    await db.insert(entitlement).values({
      subjectType: "user",
      subjectId: without.userId,
      planId: "tr-none",
      source: "test",
    });
    const notIncluded = await without.api("/transcribe/ticket", {
      method: "POST",
    });
    expect(notIncluded.status).toBe(402);
    expect((await body(notIncluded)).error.message).toContain(
      "Settings › Transcription",
    );

    const used = await readyAccount(server);
    await db.insert(entitlement).values({
      subjectType: "user",
      subjectId: used.userId,
      planId: "tr-small",
      source: "test",
    });
    await db.insert(usageEvent).values({
      userId: used.userId,
      feature: "transcription",
      resource: "x",
      units: 60,
      credits: 0,
    });
    const over = await used.api("/transcribe/ticket", { method: "POST" });
    expect(over.status).toBe(402);
    expect((await body(over)).error.code).toBe("quota_exceeded");
  });

  test("a stream that started within the allowance isn't cut off when it runs over", async () => {
    await useProvider("soniox");
    const me = await readyAccount(server);
    await db.insert(entitlement).values({
      subjectType: "user",
      subjectId: me.userId,
      planId: "tr-small",
      source: "test",
    });
    const stream = await openStream(me);

    // The allowance runs out mid-meeting; audio keeps flowing
    await db.insert(usageEvent).values({
      userId: me.userId,
      feature: "transcription",
      resource: "x",
      units: 100,
      credits: 0,
    });
    stream.socket.send(new Uint8Array(3200));
    await stream.waitFor((text) => text.includes("a transcript"));
    stream.socket.send("");
    expect((await stream.closed).code).toBe(1000);
  });

  test("signing out closes the stream, on every node, through the hub", async () => {
    await useProvider("soniox");
    const me = await readyAccount(server);
    const stream = await openStream(me);
    await stream.waitFor((text) => text.includes("hello"));
    const signedOut = await server.request("/api/auth/sign-out", {
      method: "POST",
      headers: { authorization: `Bearer ${me.token}` },
    });
    expect(signedOut.status).toBe(200);
    const closed = await stream.closed;
    expect(closed.code).toBe(4403);
    expect(closed.reason).toBe("This device was signed out");
  });

  test("a ticket asked for by a session that has since ended opens nothing", async () => {
    await useProvider("soniox");
    const me = await readyAccount(server);
    const issued = await body(
      await me.api("/transcribe/ticket", { method: "POST" }),
    );
    await server.request("/api/auth/sign-out", {
      method: "POST",
      headers: { authorization: `Bearer ${me.token}` },
    });
    const refused = await fetch(
      `http://localhost:${listener.port}/api/v1/transcribe/stream?ticket=${issued.ticket}`,
    );
    expect(refused.status).toBe(401);
    expect((await body(refused)).error.message).toContain("signed out");
  });

  test("a stream whose session ended without word from the hub closes at its next check", async () => {
    await useProvider("soniox");
    const me = await readyAccount(server);
    const stream = await openStream(me);
    await stream.waitFor((text) => text.includes("hello"));

    // The session goes behind Better Auth's back, so no control message is sent
    await db.delete(session).where(eq(session.userId, me.userId));
    stream.socket.send(new Uint8Array(3200));
    await Bun.sleep(100);
    expect(stream.socket.readyState).toBe(WebSocket.OPEN);

    // Once the check is due, the next audio finds it signed out
    const relay = services.transcription as unknown as {
      connections: Set<{ data: { checkedAt: number } }>;
    };
    for (const ws of relay.connections) ws.data.checkedAt = 0;
    stream.socket.send(new Uint8Array(3200));
    expect((await stream.closed).code).toBe(4403);
  });

  test("without a provider, the app is told to pick another engine", async () => {
    const me = await readyAccount(server);
    const response = await me.api("/transcribe/ticket", { method: "POST" });
    expect(response.status).toBe(503);
    expect((await body(response)).error.code).toBe("not_set_up");
    const document = await body(await server.request("/.well-known/cilica"));
    expect(document.features.transcription).toBeUndefined();
  });
});

describe("files", () => {
  test("relays an OpenAI-style file with the server's key and model, metering the reported duration", async () => {
    const provider = await useProvider("openai", { model: "whisper-pinned" });
    const me = await readyAccount(server);
    const form = new FormData();
    form.set("file", new Blob([wav(2)], { type: "audio/wav" }), "audio.wav");
    form.set("model", "client-choice");
    form.set("language", "en");
    form.set("callback_url", "https://elsewhere.example/hook");
    const response = await me.api("/transcribe/file", {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(200);
    expect((await body(response)).text).toBe("a file transcript");

    const seen = files.seen.at(-1)!;
    expect(seen.headers.get("authorization")).toBe(`Bearer ${SERVER_KEY}`);
    expect(seen.fields).toEqual({ model: "whisper-pinned", language: "en" });
    expect(seen.fileBytes).toBe(44 + 64_000);

    // 3.2 seconds reported, rounded up
    const [row] = await usage(me);
    expect(row).toMatchObject({
      feature: "transcription",
      resource: provider.id,
      units: 4,
    });

    // And the person sees it
    expect((await body(await me.api("/me"))).usage.transcriptionSeconds).toBe(
      4,
    );
  });

  test("streams and files each go to the provider kind that speaks them", async () => {
    await useProvider("openai");
    const me = await readyAccount(server);
    const ticket = await me.api("/transcribe/ticket", { method: "POST" });
    expect(ticket.status).toBe(409);
    expect((await body(ticket)).error.code).toBe("wrong_transport");
  });
});

describe("duration billed when the provider reports none", () => {
  /** `wav(seconds)` with header fields changed: `[offset, bytes, value]`, little-endian. */
  const forged = (
    seconds: number,
    ...fields: Array<[number, 2 | 4, number]>
  ) => {
    const bytes = wav(seconds);
    const view = new DataView(bytes.buffer);
    for (const [offset, size, value] of fields)
      if (size === 2) view.setUint16(offset, value, true);
      else view.setUint32(offset, value, true);
    return bytes;
  };

  /** `wav(seconds)` with a chunk of `junk` bytes before its `fmt ` chunk. */
  const withJunkChunk = (seconds: number, junk: Uint8Array) => {
    const plain = wav(seconds);
    const chunk = new Uint8Array(8 + junk.byteLength);
    chunk.set(new TextEncoder().encode("JUNK"), 0);
    new DataView(chunk.buffer).setUint32(4, junk.byteLength, true);
    chunk.set(junk, 8);
    const out = new Uint8Array(plain.byteLength + chunk.byteLength);
    out.set(plain.subarray(0, 12), 0);
    out.set(chunk, 12);
    out.set(plain.subarray(12), 12 + chunk.byteLength);
    return out;
  };

  /** Junk shaped like a `fmt ` body claiming a byte rate of 4 GB/s. */
  const fakeFormat = new Uint8Array(16);
  new DataView(fakeFormat.buffer).setUint32(4, 0xffff_ffff, true);

  test.each([
    ["an honest 16 kHz mono file", wav(10), 10],
    [
      "a byte rate claiming far more than the samples",
      forged(10, [28, 4, 3_200_000]),
      10,
    ],
    [
      "a block size claiming more than the samples",
      forged(10, [32, 2, 64]),
      10,
    ],
    [
      "a sample rate beyond any real one",
      forged(10, [24, 4, 0xffff_ffff], [28, 4, 0xffff_ffff]),
      Math.ceil(320_000 / (48_000 * 2 * 4)),
    ],
    ["a byte rate of zero", forged(10, [28, 4, 0]), 10],
    ["another chunk before the format", withJunkChunk(10, fakeFormat), 10],
    [
      "a data chunk claiming fewer bytes than it holds",
      forged(10, [40, 4, 2]),
      10,
    ],
    ["a compressed format inside WAV", forged(10, [20, 2, 0x55]), 21],
    ["not WAV at all", new Uint8Array(32_000), 2],
    ["almost nothing", new Uint8Array(10), 1],
  ] as const)("%s", async (_, bytes, seconds) => {
    expect(await estimateSeconds(new Blob([bytes]))).toBe(seconds);
  });
});
