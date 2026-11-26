import type { TranscriptionProviderKind } from "../db/schema/index.ts";

/** How the app talks to a provider: a live WebSocket stream, or one file upload per utterance. */
export type TranscriptionTransport = "stream" | "file";

/** An upstream connection: where to connect and with which headers. Holds the key; never log it. */
export interface UpstreamTarget {
  url: string;
  headers: Record<string, string>;
}

/**
 * One provider's streaming protocol, as far as the relay needs to know it: where it lives, how its
 * key goes on the connection, which of the client's query parameters may pass, and how to say
 * "that's all the audio" when testing it. Everything else is relayed byte for byte, so the app
 * keeps speaking each provider's protocol exactly as it does with its own key.
 */
export interface StreamDialect {
  defaultUrl: string;
  /** Query parameters the app sets that may reach the provider. Anything else is dropped. */
  query: readonly string[];
  /** The query parameter that picks the model, when the admin fixes one. */
  modelParam?: string;
  /** Upstream headers carrying `key`. */
  auth(key: string): Record<string, string>;
  /**
   * Rewrites the client's first message, for providers that take their settings in it. Returns
   * the message unchanged when there's nothing to rewrite.
   */
  firstMessage?(message: string, key: string, model: string | null): string;
  /** Messages that configure a stream and end it at once, for testing the connection. */
  probe(model: string | null): { query: string; messages: string[] };
}

// ---------- Streaming providers ---------- //

/**
 * Soniox real-time. Settings go in the first text message; the app authenticates with a header,
 * but the message may also carry `api_key`, which is replaced with the server's.
 */
const soniox: StreamDialect = {
  defaultUrl: "wss://stt-rt.soniox.com/transcribe-websocket",
  query: [],
  auth: (key) => ({ authorization: `Bearer ${key}` }),
  firstMessage(message, key, model) {
    let config: unknown;
    try {
      config = JSON.parse(message);
    } catch {
      return message;
    }
    if (!config || typeof config !== "object" || Array.isArray(config))
      return message;
    const rewritten: Record<string, unknown> = { ...config };
    if ("api_key" in rewritten) rewritten.api_key = key;
    if (model) rewritten.model = model;
    return JSON.stringify(rewritten);
  },
  probe: (model) => ({
    query: "",
    messages: [
      JSON.stringify({
        model: model ?? "stt-rt-v6",
        audio_format: "pcm_s16le",
        sample_rate: 16000,
        num_channels: 1,
      }),
      "",
    ],
  }),
};

/** Deepgram live streaming. Settings are query parameters; the key goes in `Authorization: Token`. */
const deepgram: StreamDialect = {
  defaultUrl: "wss://api.deepgram.com/v1/listen",
  query: [
    "model",
    "language",
    "encoding",
    "sample_rate",
    "channels",
    "multichannel",
    "interim_results",
    "endpointing",
    "utterance_end_ms",
    "vad_events",
    "smart_format",
    "punctuate",
    "numerals",
    "diarize",
    "keyterm",
  ],
  modelParam: "model",
  auth: (key) => ({ authorization: `Token ${key}` }),
  probe: (model) => ({
    query: `model=${encodeURIComponent(model ?? "nova-3")}&encoding=linear16&sample_rate=16000`,
    messages: [JSON.stringify({ type: "CloseStream" })],
  }),
};

/**
 * AssemblyAI streaming v3. Settings are query parameters; the key goes in `Authorization`. The
 * relay is a server, so it sends the key on the connection itself rather than minting a temporary
 * browser token.
 */
const assemblyai: StreamDialect = {
  defaultUrl: "wss://streaming.assemblyai.com/v3/ws",
  query: [
    "sample_rate",
    "encoding",
    "speech_model",
    "format_turns",
    "language_detection",
    "speaker_labels",
    "end_of_turn_confidence_threshold",
    "min_end_of_turn_silence_when_confident",
    "max_turn_silence",
    "keyterms_prompt",
  ],
  modelParam: "speech_model",
  auth: (key) => ({ authorization: key }),
  probe: (model) => ({
    query: `sample_rate=16000&encoding=pcm_s16le${model ? `&speech_model=${encodeURIComponent(model)}` : ""}`,
    messages: [JSON.stringify({ type: "Terminate" })],
  }),
};

/** Streaming dialects by provider kind. */
export const STREAM_DIALECTS: Partial<
  Record<TranscriptionProviderKind, StreamDialect>
> = { soniox, deepgram, assemblyai };

// ---------- File providers ---------- //

/** The standard address for OpenAI's own transcription API. */
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** The model used with OpenAI when the admin doesn't pick one. */
export const OPENAI_DEFAULT_MODEL = "gpt-transcribe";

/** Form fields the app sends with a file that may reach the provider. */
export const FILE_FIELDS = [
  "language",
  "prompt",
  "response_format",
  "temperature",
] as const;

// ---------- Kinds ---------- //

/** How the app reaches each kind of provider. */
export function transportOf(
  kind: TranscriptionProviderKind,
): TranscriptionTransport {
  return STREAM_DIALECTS[kind] ? "stream" : "file";
}

/** Whether the provider can say who's speaking while the meeting is live. */
export function hasLiveSpeakers(kind: TranscriptionProviderKind): boolean {
  return transportOf(kind) === "stream";
}

/** Builds the upstream connection for a stream from the app's query and the server's settings. */
export function streamTarget(
  dialect: StreamDialect,
  base: URL,
  clientQuery: URLSearchParams,
  key: string,
  model: string | null,
): UpstreamTarget {
  // Only the parameters the provider's protocol needs, with the admin's model if set
  const url = new URL(base.href);
  for (const name of dialect.query) {
    for (const value of clientQuery.getAll(name))
      url.searchParams.append(name, value);
  }
  if (model && dialect.modelParam)
    url.searchParams.set(dialect.modelParam, model);
  return { url: url.href, headers: dialect.auth(key) };
}
