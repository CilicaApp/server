import type { AiProtocol } from "./providers.ts";

/** Tokens one request used. */
export interface TokenUsage {
  input: number;
  output: number;
}

/** Rough characters per token, for estimates when a reply ends before the provider reports usage. */
const CHARS_PER_TOKEN = 4;

/**
 * Reads token usage from an upstream response as it passes through, without keeping it (plan
 * §11). Streamed responses are read one SSE line at a time and only the current line is held;
 * a plain JSON response is held until it ends, then parsed and dropped.
 *
 * When a stream ends early (the person stopped the reply, or the connection dropped) the
 * provider never sends its final count, so the meter estimates output from how much text arrived
 * and input from the request (`estimateInputTokens`), even when the reply was stopped before the
 * provider said anything. Providers still bill for what they generated, so stopping a reply isn't
 * free.
 */
export abstract class UsageMeter {
  protected input = 0;
  protected output: number | undefined;
  protected streamedChars = 0;
  private readonly decoder = new TextDecoder();
  private pending = "";

  /**
   * @param streaming whether the response is SSE rather than one JSON document
   * @param inputEstimate tokens to assume for the prompt if the provider never reports them
   */
  constructor(
    private readonly streaming: boolean,
    private readonly inputEstimate: number,
  ) {}

  /** Builds the meter for a protocol. */
  static for(
    protocol: AiProtocol,
    streaming: boolean,
    inputEstimate: number,
  ): UsageMeter {
    return protocol === "anthropic"
      ? new AnthropicMeter(streaming, inputEstimate)
      : new OpenAiMeter(streaming, inputEstimate);
  }

  /** Feeds the next chunk of the response body. */
  feed(chunk: Uint8Array): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    if (!this.streaming) return;

    // Handle every complete line; keep only the unfinished one
    const lines = this.pending.split("\n");
    this.pending = lines.pop() ?? "";
    for (const line of lines) this.line(line);
  }

  /** The usage, once the response has ended or been cut off. */
  finish(): TokenUsage {
    // A plain JSON reply is parsed whole; a stream's last line may lack its newline
    this.pending += this.decoder.decode();
    if (this.streaming) this.line(this.pending);
    else this.parse(this.pending, true);
    this.pending = "";

    return {
      input: this.input || this.inputEstimate,
      output: this.output ?? Math.ceil(this.streamedChars / CHARS_PER_TOKEN),
    };
  }

  /** Reads one SSE line; only `data:` lines carry anything. */
  private line(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    this.parse(trimmed.slice(5).trim(), false);
  }

  /** Parses one JSON payload, ignoring anything that isn't JSON (such as `[DONE]`). */
  private parse(text: string, whole: boolean): void {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (value && typeof value === "object")
      this.read(value as Record<string, any>, whole);
  }

  /** Takes usage (and, while streaming, text length) from one parsed payload. */
  protected abstract read(value: Record<string, any>, whole: boolean): void;
}

// ---------- Protocols ---------- //

/** A non-negative integer from a usage field, or 0. */
function count(value: unknown): number {
  return typeof value === "number" && value > 0 ? Math.floor(value) : 0;
}

/** Length of a string field, or 0. */
function chars(value: unknown): number {
  return typeof value === "string" ? value.length : 0;
}

/**
 * Anthropic Messages. Streams report input (with cache reads and writes) in `message_start` and
 * the running output total in `message_delta`; a plain reply has one `usage` object.
 */
class AnthropicMeter extends UsageMeter {
  protected read(value: Record<string, any>, whole: boolean): void {
    // A whole reply, or the start of a stream
    const usage = whole ? value.usage : value.message?.usage;
    if ((whole || value.type === "message_start") && usage) {
      this.input =
        count(usage.input_tokens) +
        count(usage.cache_creation_input_tokens) +
        count(usage.cache_read_input_tokens);
      if (whole) this.output = count(usage.output_tokens);
      return;
    }

    // The running output total near the end of a stream
    if (value.type === "message_delta" && value.usage) {
      this.output = count(value.usage.output_tokens);
      return;
    }

    // Text as it streams, for the estimate if the stream is cut off
    if (value.type === "content_block_delta" && value.delta)
      this.streamedChars +=
        chars(value.delta.text) +
        chars(value.delta.partial_json) +
        chars(value.delta.thinking);
  }
}

/**
 * OpenAI Chat Completions (and Ollama's compatible endpoint). Streams report usage in their last
 * chunk because the gateway asks for `stream_options.include_usage`; a plain reply has `usage`.
 */
class OpenAiMeter extends UsageMeter {
  protected read(value: Record<string, any>): void {
    // Usage, at the end of a stream or in a whole reply
    if (value.usage && typeof value.usage === "object") {
      this.input = count(value.usage.prompt_tokens);
      this.output = count(value.usage.completion_tokens);
    }

    // Text as it streams, for the estimate if the stream is cut off
    for (const choice of Array.isArray(value.choices) ? value.choices : []) {
      const delta = choice?.delta;
      if (!delta) continue;
      this.streamedChars +=
        chars(delta.content) + chars(delta.reasoning_content);
      for (const call of Array.isArray(delta.tool_calls)
        ? delta.tool_calls
        : [])
        this.streamedChars += chars(call?.function?.arguments);
    }
  }
}

/**
 * Estimates prompt tokens from the text in a request, for replies cut off before the provider
 * reports usage: the system prompt, message text, tool calls and results, and tool definitions.
 * Images and other attachments aren't counted. Never less than one token, so a request that
 * reached the provider is always metered.
 */
export function estimateInputTokens(body: Record<string, any>): number {
  let total = textOf(body.system) + jsonLength(body.tools);
  for (const message of Array.isArray(body.messages) ? body.messages : [])
    total += textOf(message?.content);
  return Math.max(1, Math.ceil(total / CHARS_PER_TOKEN));
}

/**
 * Characters of text in a prompt or message content: a string, or parts holding text, a tool
 * call's input (Anthropic `tool_use`) or a tool's result (`tool_result`).
 */
function textOf(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    total += chars(part?.text);
    if (part?.type === "tool_use") total += jsonLength(part.input);
    if (part?.type === "tool_result") total += textOf(part.content);
  }
  return total;
}

/** Length of a value written as JSON, or 0 when there is none. */
function jsonLength(value: unknown): number {
  return value === undefined || value === null
    ? 0
    : JSON.stringify(value).length;
}
