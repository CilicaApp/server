/**
 * Local stand-ins for AI and transcription providers, started with `Bun.serve`, so the gateway
 * and the relay can be tested end to end without the internet. Each records what it was sent.
 */
import type { Server } from "bun";

/** One request a fake provider received. */
export interface SeenRequest {
  path: string;
  headers: Headers;
  body: any;
}

/**
 * How a fake AI provider answers. `hold` sends half a reply (or, unstreamed, nothing) until
 * `release()`; `quiet` streams nothing but a comment until then.
 */
export type AiMode = "ok" | "fail" | "refuse" | "hold" | "quiet";

/** A fake AI provider with controls. */
export interface FakeAi {
  url: string;
  seen: SeenRequest[];
  mode: AiMode;
  /** Text the provider streams back as the reply. */
  reply: string;
  /** Lets held replies finish. */
  release(): void;
  stop(): void;
}

const encoder = new TextEncoder();

/** Formats one SSE event. */
function sse(event: string | null, data: unknown): string {
  return `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

/** A body that sends `head` now and `tail` once `gate` resolves. */
function heldStream(
  head: string[],
  tail: string[],
  gate: Promise<void>,
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      for (const part of head) controller.enqueue(encoder.encode(part));
      await gate;
      for (const part of tail) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

/** Starts a fake AI provider speaking `protocol`. */
export function fakeAi(protocol: "anthropic" | "openai"): FakeAi {
  let open: () => void = () => undefined;
  let gate = new Promise<void>((resolve) => (open = resolve));
  const fake: FakeAi = {
    url: "",
    seen: [],
    mode: "ok",
    reply: "Hello there",
    release: () => {
      open();
      gate = new Promise<void>((resolve) => (open = resolve));
    },
    stop: () => server.stop(true),
  };

  const server: Server<undefined> = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body: any = request.method === "POST" ? await request.json() : null;
      fake.seen.push({ path, headers: request.headers, body });

      // Failure modes
      if (fake.mode === "fail")
        return Response.json(
          { error: { message: "overloaded" } },
          { status: 500 },
        );
      if (fake.mode === "refuse")
        return Response.json(
          {
            type: "error",
            error: { type: "authentication_error", message: "invalid key" },
          },
          { status: 401 },
        );
      if (request.method === "GET")
        return Response.json({ data: [{ id: "upstream-model" }] });

      // Plain replies, held whole
      if (!body.stream && fake.mode === "hold") await gate;
      if (!body.stream)
        return Response.json(
          protocol === "anthropic"
            ? {
                type: "message",
                content: [{ type: "text", text: fake.reply }],
                usage: { input_tokens: 10, output_tokens: 5 },
              }
            : {
                choices: [
                  { message: { role: "assistant", content: fake.reply } },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              },
        );

      // Streamed replies: the text, then the usage
      const head =
        protocol === "anthropic"
          ? [
              sse("message_start", {
                type: "message_start",
                message: {
                  usage: {
                    input_tokens: 100,
                    cache_read_input_tokens: 20,
                    output_tokens: 1,
                  },
                },
              }),
              sse("content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: fake.reply },
              }),
            ]
          : [
              sse(null, {
                choices: [{ index: 0, delta: { content: fake.reply } }],
              }),
            ];
      const tail =
        protocol === "anthropic"
          ? [
              sse("message_delta", {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 50 },
              }),
              sse("message_stop", { type: "message_stop" }),
            ]
          : [
              sse(null, {
                choices: [],
                usage: { prompt_tokens: 30, completion_tokens: 7 },
              }),
              sse(null, "[DONE]"),
            ];
      return new Response(
        fake.mode === "hold"
          ? heldStream(head, tail, gate)
          : fake.mode === "quiet"
            ? heldStream([": waiting\n\n"], [...head, ...tail], gate)
            : heldStream(head, tail, Promise.resolve()),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  fake.url = `http://localhost:${server.port}`;
  return fake;
}

/** A fake streaming transcription provider. */
export interface FakeStt {
  url: string;
  /** Upgrade requests: their headers and query. */
  connections: Array<{ headers: Headers; query: URLSearchParams }>;
  /** Text frames the provider received. */
  texts: string[];
  /** Binary frames the provider received. */
  audio: Uint8Array[];
  stop(): void;
}

/**
 * A Soniox-like provider: answers each audio frame with a final token holding `transcript`, and
 * an empty text frame with `finished`. It greets each stream first, so early messages can be
 * checked to reach the client.
 */
export function fakeStreamingStt(transcript: string): FakeStt {
  const fake: FakeStt = {
    url: "",
    connections: [],
    texts: [],
    audio: [],
    stop: () => server.stop(true),
  };
  const server = Bun.serve({
    port: 0,
    fetch(request, bun) {
      fake.connections.push({
        headers: request.headers,
        query: new URL(request.url).searchParams,
      });
      return bun.upgrade(request, { data: undefined })
        ? undefined
        : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "hello" }));
      },
      message(ws, message) {
        if (typeof message !== "string") {
          fake.audio.push(new Uint8Array(message));
          ws.send(
            JSON.stringify({ tokens: [{ text: transcript, is_final: true }] }),
          );
          return;
        }
        fake.texts.push(message);
        if (message === "") {
          ws.send(JSON.stringify({ tokens: [], finished: true }));
          ws.close(1000, "done");
        }
      },
    },
  });
  fake.url = `ws://localhost:${server.port}/transcribe-websocket`;
  return fake;
}

/** A fake OpenAI-style file transcription provider. */
export interface FakeFileStt {
  url: string;
  seen: Array<{
    headers: Headers;
    fields: Record<string, string>;
    fileBytes: number;
  }>;
  stop(): void;
}

/** Answers `/audio/transcriptions` with `transcript` and a reported duration of `seconds`. */
export function fakeFileStt(transcript: string, seconds: number): FakeFileStt {
  const fake: FakeFileStt = {
    url: "",
    seen: [],
    stop: () => server.stop(true),
  };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const form = await request.formData();
      const fields: Record<string, string> = {};
      let fileBytes = 0;
      for (const [name, value] of form.entries()) {
        if (typeof value === "string") fields[name] = value;
        else fileBytes = value.size;
      }
      fake.seen.push({ headers: request.headers, fields, fileBytes });
      return Response.json({
        text: transcript,
        usage: { type: "duration", seconds },
      });
    },
  });
  fake.url = `http://localhost:${server.port}/v1`;
  return fake;
}

/** A WAV file of `seconds` of 16 kHz mono silence (with `marker` bytes inside, for leak checks). */
export function wav(seconds: number, marker = ""): Uint8Array {
  const dataBytes = seconds * 32_000;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  out.set(encoder.encode("RIFF"), 0);
  view.setUint32(4, 36 + dataBytes, true);
  out.set(encoder.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  out.set(encoder.encode("data"), 36);
  view.setUint32(40, dataBytes, true);
  out.set(encoder.encode(marker), 44);
  return out;
}
