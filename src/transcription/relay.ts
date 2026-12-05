import type { Server, ServerWebSocket } from "bun";
import { type TicketHolder, Tickets } from "../crypto/tickets.ts";
import { type ErrorBody, HttpError } from "../http/errors.ts";
import type { Keys } from "../keys/keys.ts";
import type { CircuitBreaker } from "../limits/circuit-breaker.ts";
import type { Lease, Limiter } from "../limits/limiter.ts";
import type { Logger } from "../logger.ts";
import {
  UpstreamAddressError,
  type UpstreamPolicy,
} from "../providers/upstream.ts";
import type { PinnedHost } from "../net/pinned-host.ts";
import {
  ACCESS_ENDED,
  type Hub,
  type Revocation,
  SIGNED_OUT,
} from "../realtime/hub.ts";
import type { Admission, Metering } from "../usage/metering.ts";
import {
  FILE_FIELDS,
  STREAM_DIALECTS,
  type StreamDialect,
  streamTarget,
} from "./dialects.ts";
import type { ActiveProvider, TranscriptionProviders } from "./providers.ts";

// ---------- Limits ---------- //

/** Streams (or file uploads) one account can have open at once: a call's two channels. */
export const MAX_ACTIVE_STREAMS = 2;

/** Stream tickets and file uploads one account can ask for per minute. */
const REQUESTS_PER_MINUTE = 120;

/** How long to wait for the provider to accept a stream. */
const CONNECT_TIMEOUT_MS = 10_000;

/** How long to wait for the provider to transcribe one file. */
const FILE_TIMEOUT_MS = 120_000;

/** Audio queued for a slow provider before the stream is given up. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/** Bytes per second assumed for compressed audio when the provider doesn't report a duration. */
const COMPRESSED_BYTES_PER_SECOND = 16_000;

/** Highest byte rate an uncompressed WAV is billed at: 48 kHz stereo, 32-bit samples. */
const MAX_PCM_BYTES_PER_SECOND = 48_000 * 2 * 4;

/** How much of a file's start is searched for a WAV's `fmt ` and `data` chunks. */
const WAV_HEADER_SCAN = 4096;

/**
 * How often a stream checks again that its device is still signed in, on top of the hub's word
 * when a session ends. Audio arrives many times a second, so not on every frame.
 */
const SIGNED_IN_CHECK_MS = 30_000;

// ---------- Types ---------- //

/** Per-connection state for a relayed stream. */
export interface TranscriptionConnection {
  /** Tells transcription sockets apart from realtime ones on the same listener. */
  kind: "transcription";
  /** Who opened it, and the session the ticket was asked with: the stream lasts only as long. */
  userId: string;
  deviceId: string;
  sessionId: string;
  /** When the device was last found still signed in. */
  checkedAt: number;
  admission: Admission;
  providerId: string;
  dialect: StreamDialect;
  apiKey: string;
  model: string | null;
  creditsPerHour: number;
  upstream: OpenUpstream;
  leases: Lease[];
  sentFirst: boolean;
  openedAt: number;
  finished: boolean;
}

/**
 * A provider stream that's open and authenticated. Its messages are held until the client's
 * socket opens, then delivered straight to it.
 */
interface OpenUpstream {
  socket: WebSocket;
  early: Array<string | Buffer>;
  client: ServerWebSocket<TranscriptionConnection> | undefined;
}

// ---------- TranscriptionRelay ---------- //

/**
 * Cloud transcription through the server (plan §11). The app keeps speaking the provider's own
 * protocol exactly as it does with its own key; the relay puts the server's key on the connection
 * in the provider's way, checks the plan and quota when a stream starts, caps open streams, and
 * meters the seconds.
 *
 * - Live streams (Soniox, Deepgram, AssemblyAI) are WebSockets relayed frame by frame.
 * - OpenAI and OpenAI-compatible services take one file per utterance, relayed as a multipart
 *   upload.
 *
 * Audio and transcripts pass through memory only: nothing is written, cached or logged. A stream
 * that starts within quota is never cut off mid-meeting; the quota only stops the next one.
 */
export class TranscriptionRelay {
  private readonly connections = new Set<
    ServerWebSocket<TranscriptionConnection>
  >();

  private constructor(
    private readonly providers: TranscriptionProviders,
    private readonly metering: Metering,
    private readonly limiter: Limiter,
    private readonly breaker: CircuitBreaker,
    private readonly policy: UpstreamPolicy,
    private readonly logger: Logger,
    private readonly tickets: Tickets,
    private readonly devices: Pick<Keys, "stillSignedIn">,
  ) {}

  /**
   * Builds the relay, deriving its ticket key from the master key. It listens on the hub for
   * sessions that ended and devices removed, on every node, and closes their streams.
   */
  static async create(
    parts: {
      providers: TranscriptionProviders;
      metering: Metering;
      limiter: Limiter;
      breaker: CircuitBreaker;
      policy: UpstreamPolicy;
      logger: Logger;
      devices: Pick<Keys, "stillSignedIn">;
      hub: Pick<Hub, "onControl">;
    },
    masterKey: Uint8Array<ArrayBuffer>,
  ): Promise<TranscriptionRelay> {
    const relay = new TranscriptionRelay(
      parts.providers,
      parts.metering,
      parts.limiter,
      parts.breaker,
      parts.policy,
      parts.logger,
      await Tickets.create(masterKey, "transcription-tickets", parts.limiter),
      parts.devices,
    );
    parts.hub.onControl((message) => relay.applyRevocation(message));
    return relay;
  }

  // ---------- Tickets ---------- //

  /**
   * A one-minute ticket for opening a stream, after checking now what the stream will check
   * again, so the app hears about a plan or quota problem before it starts recording.
   */
  async ticket(holder: TicketHolder) {
    const active = await this.streamingProvider();
    const admission = await this.metering.admit(holder.userId, "transcription");
    await this.countRequest(holder.userId);
    return {
      ticket: this.tickets.issue(holder),
      expiresInSeconds: 60,
      protocol: active.provider.kind,
      provider: { name: active.provider.name, model: active.model },
      usageWarningPercent: admission.warningPercent ?? null,
    };
  }

  // ---------- Streams ---------- //

  /**
   * Opens the provider's stream, then upgrades the client's request to a WebSocket joined to it.
   * Connecting upstream first means a refusal (plan, quota, limits, a provider that's down) is an
   * ordinary HTTP error the app can read. Returns `undefined` when the upgrade happened.
   */
  async upgrade(
    request: Request,
    server: Server<unknown>,
  ): Promise<Response | undefined> {
    const leases: Lease[] = [];
    try {
      // The ticket comes in the header the app already sends its key in, or the query for browsers
      const url = new URL(request.url);
      const holder = await this.tickets.redeem(
        url.searchParams.get("ticket") ?? bearer(request.headers),
      );
      if (!holder?.sessionId)
        throw HttpError.unauthorized(
          "This stream's ticket has expired. Ask for a new one.",
        );

      // The device is still signed in with the session that asked for the ticket
      const { userId, deviceId, sessionId } = holder;
      if (!(await this.devices.stillSignedIn(userId, deviceId, sessionId)))
        throw HttpError.unauthorized(
          "This device was signed out. Sign in again to transcribe.",
        );

      // Plan, quota and limits
      const active = await this.streamingProvider();
      const admission = await this.metering.admit(
        holder.userId,
        "transcription",
      );
      leases.push(...(await this.acquire(holder.userId, active)));

      // Connect upstream, then join the client to it
      const dialect = STREAM_DIALECTS[active.provider.kind]!;
      const host = await this.checkedAddress(active);
      const opened = await this.connect(
        active,
        host,
        streamTarget(
          dialect,
          host.url,
          url.searchParams,
          active.apiKey!,
          active.model,
        ),
      );
      const data: TranscriptionConnection = {
        kind: "transcription",
        userId,
        deviceId,
        sessionId,
        checkedAt: Date.now(),
        admission,
        providerId: active.provider.id,
        dialect,
        apiKey: active.apiKey!,
        model: active.model,
        creditsPerHour: active.provider.creditsPerHour ?? 0,
        upstream: opened,
        leases,
        sentFirst: false,
        openedAt: Date.now(),
        finished: false,
      };
      if (!server.upgrade(request, { data })) {
        opened.socket.close();
        throw new HttpError(
          426,
          "upgrade_required",
          "Open this address as a WebSocket.",
        );
      }
      return undefined;
    } catch (error) {
      for (const lease of leases) await lease.release();
      return refusal(error, this.logger);
    }
  }

  /** The handlers for this kind of socket, called by the listener's socket router. */
  readonly handlers = {
    /** Joins the client to its provider stream and starts the clock. */
    open: (ws: ServerWebSocket<TranscriptionConnection>) => {
      this.connections.add(ws);
      const { upstream } = ws.data;
      ws.data.openedAt = Date.now();

      // Deliver what the provider already said, then everything as it arrives
      for (const message of upstream.early.splice(0)) ws.send(message);
      upstream.client = ws;
      upstream.socket.addEventListener("close", (event) =>
        this.finish(ws, closeCode(event.code), event.reason),
      );
      upstream.socket.addEventListener("error", () =>
        this.finish(ws, 1011, "The transcription service dropped the stream."),
      );
      if (upstream.socket.readyState >= WebSocket.CLOSING)
        this.finish(ws, 1011, "The transcription service closed the stream.");
    },
    /** Relays one client frame upstream, rewriting the settings message where the protocol has one. */
    message: (
      ws: ServerWebSocket<TranscriptionConnection>,
      message: string | Buffer,
    ) => {
      const data = ws.data;
      const upstream = data.upstream.socket;
      if (upstream.readyState !== WebSocket.OPEN) return;

      // Give up rather than queue without end behind a stalled provider
      if (upstream.bufferedAmount > MAX_BUFFERED_BYTES)
        return this.finish(ws, 1011, "The transcription service fell behind.");

      // Now and then, check the device is still signed in, in case the hub's word was lost
      if (Date.now() - data.checkedAt > SIGNED_IN_CHECK_MS) {
        data.checkedAt = Date.now();
        void this.recheck(ws);
      }

      // The first message may carry the provider's settings, rewritten with the server's key
      if (
        !data.sentFirst &&
        typeof message === "string" &&
        data.dialect.firstMessage
      )
        message = data.dialect.firstMessage(message, data.apiKey, data.model);
      data.sentFirst = true;
      upstream.send(message);
    },
    /** The client went away: end the provider stream too. */
    close: (ws: ServerWebSocket<TranscriptionConnection>) => {
      this.finish(ws, 1000, "");
    },
  };

  // ---------- Access ---------- //

  /**
   * Applies a hub control message to this node's streams: a session that ended (signed out,
   * revoked, suspended, password reset) or a removed device closes its streams. Space and link
   * messages don't concern transcription.
   */
  private applyRevocation(message: Revocation): void {
    for (const ws of this.connections) {
      const ended =
        ("sessionId" in message && ws.data.sessionId === message.sessionId) ||
        ("deviceId" in message && ws.data.deviceId === message.deviceId);
      if (ended) this.finish(ws, ACCESS_ENDED, SIGNED_OUT);
    }
  }

  /** Closes a stream whose device is no longer signed in with the session it opened with. */
  private async recheck(
    ws: ServerWebSocket<TranscriptionConnection>,
  ): Promise<void> {
    // A database hiccup doesn't cut a meeting off; the next check decides
    const { userId, deviceId, sessionId } = ws.data;
    const signedIn = await this.devices
      .stillSignedIn(userId, deviceId, sessionId)
      .catch(() => true);
    if (!signedIn) this.finish(ws, ACCESS_ENDED, SIGNED_OUT);
  }

  /** Closes every stream when the node shuts down; the app reconnects to another node. */
  async drain(): Promise<void> {
    for (const ws of this.connections)
      this.finish(ws, 1001, "Server restarting");
  }

  /** How many streams this node is relaying, for metrics. */
  get connectionCount(): number {
    return this.connections.size;
  }

  // ---------- Files ---------- //

  /**
   * Relays one OpenAI-style transcription upload (`multipart/form-data` with `file`). Only the
   * form fields the protocol needs are passed on; the model is the server's choice.
   */
  async transcribeFile(userId: string, request: Request): Promise<Response> {
    // Plan, quota and limits
    const active = await this.providers.active();
    if (!active) throw notSetUp();
    if (active.transport !== "file")
      throw HttpError.conflict(
        "This server transcribes live streams. Ask for a stream ticket instead.",
        "wrong_transport",
      );
    const admission = await this.metering.admit(userId, "transcription");
    await this.countRequest(userId);
    const leases = await this.acquire(userId, active);

    try {
      // Rebuild the form from the fields the provider needs
      const form = await request.formData().catch(() => undefined);
      const file = form?.get("file");
      if (!form || !(file instanceof Blob))
        throw HttpError.badRequest(
          "Send the audio as a multipart form with a file field.",
        );
      const outgoing = new FormData();
      outgoing.set("file", file, "audio.wav");
      outgoing.set("model", active.model!);
      for (const name of FILE_FIELDS) {
        const value = form.get(name);
        if (typeof value === "string") outgoing.set(name, value);
      }

      // Send it with the server's key
      const host = await this.checkedAddress(active);
      let response: Response;
      try {
        response = await host.fetch(
          `${host.url.href.replace(/\/+$/, "")}/audio/transcriptions`,
          {
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.any([
              request.signal,
              AbortSignal.timeout(FILE_TIMEOUT_MS),
            ]),
            headers: active.apiKey
              ? { authorization: `Bearer ${active.apiKey}` }
              : {},
            body: outgoing,
          },
        );
      } catch {
        this.breaker.failed(active.provider.id);
        throw unreachable(active);
      }
      const text = await response.text();

      // Errors: the server's key is the admin's problem; anything else passes through
      if (response.status === 401 || response.status === 403) {
        this.breaker.failed(active.provider.id);
        throw keyRefused(active);
      }
      if (
        response.status >= 500 ||
        (response.status >= 300 && response.status < 400)
      )
        this.breaker.failed(active.provider.id);
      else this.breaker.succeeded(active.provider.id);

      // Meter the provider's duration, or an estimate from the audio
      if (response.ok)
        await this.metering.record(admission, {
          resource: active.provider.id,
          ...charge(
            active.provider.creditsPerHour ?? 0,
            reportedSeconds(text) ?? (await estimateSeconds(file)),
          ),
        });
      const headers = new Headers({
        "content-type":
          response.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
      });
      if (admission.warningPercent !== undefined)
        headers.set("x-cilica-usage-warning", String(admission.warningPercent));
      return new Response(text, {
        status:
          response.status >= 300 && response.status < 400
            ? 502
            : response.status,
        headers,
      });
    } finally {
      for (const lease of leases) await lease.release();
    }
  }

  // ---------- Helpers ---------- //

  /** The default provider, which must be a streaming one. */
  private async streamingProvider(): Promise<ActiveProvider> {
    const active = await this.providers.active();
    if (!active) throw notSetUp();
    if (active.transport !== "stream")
      throw HttpError.conflict(
        "This server transcribes files, not live streams. Send each recording to /api/v1/transcribe/file.",
        "wrong_transport",
      );
    return active;
  }

  /** Counts one ticket or file against the account's rate. */
  private async countRequest(userId: string): Promise<void> {
    const rate = await this.limiter.hit(
      `transcription:rate:${userId}`,
      REQUESTS_PER_MINUTE,
      60_000,
    );
    if (!rate.allowed)
      throw HttpError.tooManyRequests(rate.retryAfterMs / 1000);
  }

  /**
   * Takes a slot for the account, and one under the provider's own cap when there is one, after
   * checking the provider's circuit. Releases anything taken if a later step fails.
   */
  private async acquire(
    userId: string,
    active: ActiveProvider,
  ): Promise<Lease[]> {
    // Fail fast while the provider is down
    const wait = this.breaker.openFor(active.provider.id);
    if (wait > 0)
      throw new HttpError(
        503,
        "upstream_unavailable",
        `${active.provider.name} isn't answering right now. Try again in a minute.`,
        { "retry-after": String(Math.ceil(wait / 1000)) },
      );

    // The account's own cap
    const mine = await this.limiter.acquire(
      `transcription:active:${userId}`,
      MAX_ACTIVE_STREAMS,
    );
    if (!mine)
      throw new HttpError(
        429,
        "too_many_active",
        `You already have ${MAX_ACTIVE_STREAMS} transcriptions running. Stop one, then try again.`,
      );

    // The server's cap for the provider, kept below the provider's own limit
    if (!active.provider.maxConcurrent) return [mine];
    const shared = await this.limiter.acquire(
      `transcription:provider:${active.provider.id}`,
      active.provider.maxConcurrent,
    );
    if (shared) return [mine, shared];
    await mine.release();
    throw new HttpError(
      503,
      "server_busy",
      "Cloud transcription is busy right now. Try again in a minute.",
      { "retry-after": "60" },
    );
  }

  /** The provider's address, checked again at call time since DNS can change. */
  private async checkedAddress(active: ActiveProvider): Promise<PinnedHost> {
    try {
      return await this.policy.check(
        active.baseUrl,
        active.transport === "stream" ? "ws" : "http",
      );
    } catch (error) {
      if (error instanceof UpstreamAddressError)
        throw new HttpError(
          502,
          "upstream_unavailable",
          "This server's transcription provider address isn't allowed any more. Tell the server's admin.",
        );
      throw error;
    }
  }

  /** Opens the provider's stream with the server's key, holding its first messages for the client. */
  private connect(
    active: ActiveProvider,
    host: PinnedHost,
    target: { url: string; headers: Record<string, string> },
  ): Promise<OpenUpstream> {
    return new Promise((resolve, reject) => {
      const socket = host.webSocket(target.url, { headers: target.headers });
      const opened: OpenUpstream = { socket, early: [], client: undefined };
      const fail = (error: HttpError) => {
        clearTimeout(timer);
        this.breaker.failed(active.provider.id);
        socket.close();
        reject(error);
      };
      const timer = setTimeout(
        () => fail(unreachable(active)),
        CONNECT_TIMEOUT_MS,
      );

      // Provider messages go to the client once it's there, and wait for it until then
      socket.addEventListener("message", (event) => {
        const message = event.data as string | Buffer;
        if (opened.client) opened.client.send(message);
        else opened.early.push(message);
      });

      // A refused handshake: 401 and 403 mean the server's key, anything else the service
      const refused = (event: Event) => {
        const status = /status code: (\d{3})/.exec(
          String((event as ErrorEvent).message ?? ""),
        )?.[1];
        if (status !== "401" && status !== "403")
          return fail(unreachable(active));
        this.logger.warn("transcription provider refused the server's key", {
          providerId: active.provider.id,
          status,
        });
        fail(keyRefused(active));
      };
      socket.addEventListener("error", refused);

      // Accepted: later errors belong to the stream, not the handshake
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        socket.removeEventListener("error", refused);
        this.breaker.succeeded(active.provider.id);
        resolve(opened);
      });
    });
  }

  /** Ends a stream once: closes both sides, frees the slots and meters the seconds. */
  private finish(
    ws: ServerWebSocket<TranscriptionConnection>,
    code: number,
    reason: string,
  ): void {
    const data = ws.data;
    if (data.finished) return;
    data.finished = true;
    this.connections.delete(ws);

    // Close whichever side is still open
    if (data.upstream.socket.readyState === WebSocket.OPEN)
      data.upstream.socket.close(1000);
    if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);

    // Free the slots and meter wall-clock seconds, rounded up
    const seconds = Math.ceil((Date.now() - data.openedAt) / 1000);
    void (async () => {
      for (const lease of data.leases) await lease.release();
      await this.metering.record(data.admission, {
        resource: data.providerId,
        ...charge(data.creditsPerHour, seconds),
      });
    })();
  }
}

// ---------- Module helpers ---------- //

/** The ticket from an `Authorization` header in any scheme the app's engines use, or bare. */
function bearer(headers: Headers): string {
  const value = headers.get("authorization") ?? "";
  return value.replace(/^(Bearer|Token)\s+/i, "").trim();
}

/** Units and credits for `seconds` of audio at the provider's rate. */
function charge(
  perHour: number,
  seconds: number,
): { units: number; credits: number } {
  return { units: seconds, credits: Math.ceil((seconds * perHour) / 3600) };
}

/** The duration the provider reports in its reply, if it does. */
function reportedSeconds(text: string): number | undefined {
  try {
    const reply = JSON.parse(text);
    const seconds =
      reply?.usage?.type === "duration" ? reply.usage.seconds : reply?.duration;
    return typeof seconds === "number" && seconds > 0
      ? Math.ceil(seconds)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Seconds of audio in a file, for billing when the provider reports none. Never below one.
 *
 * Uncompressed WAV is measured from the bytes after its header at the slowest rate any of the
 * header's fields gives (sample rate × channels × sample size, sample rate × block size, and the
 * stated byte rate), capped at `MAX_PCM_BYTES_PER_SECOND`, so a field that lies can only raise the
 * bill. The `data` chunk's stated size isn't used. Everything else, compressed WAV included, is
 * estimated at `COMPRESSED_BYTES_PER_SECOND`.
 */
export async function estimateSeconds(file: Blob): Promise<number> {
  const header = new DataView(
    await file.slice(0, WAV_HEADER_SCAN).arrayBuffer(),
  );
  const pcm = pcmLayout(header);
  const seconds = pcm
    ? (file.size - pcm.dataStart) / pcm.bytesPerSecond
    : file.size / COMPRESSED_BYTES_PER_SECOND;
  return Math.max(1, Math.ceil(seconds));
}

/**
 * Where an uncompressed WAV's samples start and the byte rate to bill them at, from its chunks
 * among the first `WAV_HEADER_SCAN` bytes, or `undefined` when the file isn't one.
 */
function pcmLayout(
  header: DataView,
): { bytesPerSecond: number; dataStart: number } | undefined {
  // "RIFF" <size> "WAVE", then chunks of <id> <size> <body>, padded to even lengths
  if (
    header.byteLength < 12 ||
    header.getUint32(0, false) !== 0x52494646 || // "RIFF"
    header.getUint32(8, false) !== 0x57415645 // "WAVE"
  )
    return undefined;
  let bytesPerSecond: number | undefined;
  for (let offset = 12; offset + 8 <= header.byteLength;) {
    const id = header.getUint32(offset, false);
    const size = header.getUint32(offset + 4, true);

    // "data": the samples follow, at the rate the format chunk before it gave
    if (id === 0x64617461)
      return bytesPerSecond
        ? { bytesPerSecond, dataStart: offset + 8 }
        : undefined;

    // "fmt ": only formats whose size follows from the header (PCM, float, A-law, µ-law,
    // extensible), at the slowest rate its fields allow, ignoring any left at zero
    if (id === 0x666d7420) {
      if (size < 16 || offset + 24 > header.byteLength) return undefined;
      const format = header.getUint16(offset + 8, true);
      if (![1, 3, 6, 7, 0xfffe].includes(format)) return undefined;
      const channels = header.getUint16(offset + 10, true);
      const sampleRate = header.getUint32(offset + 12, true);
      const byteRate = header.getUint32(offset + 16, true);
      const blockAlign = header.getUint16(offset + 20, true);
      const bitsPerSample = header.getUint16(offset + 22, true);
      const rates = [
        sampleRate * channels * Math.ceil(bitsPerSample / 8),
        sampleRate * blockAlign,
        byteRate,
      ].filter((rate) => rate > 0);
      if (rates.length === 0) return undefined;
      bytesPerSecond = Math.min(...rates, MAX_PCM_BYTES_PER_SECOND);
    }
    offset += 8 + size + (size % 2);
  }
  return undefined;
}

/** A close code the client may be sent: the provider's own, or 1011 for abnormal endings. */
function closeCode(code: number): number {
  return code === 1000 ||
    (code >= 1001 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
    ? code
    : 1011;
}

/** No provider is set up (or the default one is off). */
function notSetUp(): HttpError {
  return new HttpError(
    503,
    "not_set_up",
    "Cloud transcription isn't set up on this server. Choose another engine in Settings › Transcription, or ask the server's admin.",
  );
}

/** The provider couldn't be reached. */
function unreachable(active: ActiveProvider): HttpError {
  return new HttpError(
    502,
    "upstream_unavailable",
    `${active.provider.name} couldn't be reached. Try again in a moment.`,
  );
}

/** The provider refused the server's own key. */
function keyRefused(active: ActiveProvider): HttpError {
  return new HttpError(
    502,
    "upstream_key_refused",
    `${active.provider.name} turned down this server's key. Tell the server's admin.`,
  );
}

/** Turns a refusal before the upgrade into the same JSON error the rest of the API sends. */
function refusal(error: unknown, logger: Logger): Response {
  if (error instanceof HttpError)
    return Response.json(
      {
        error: { code: error.code, message: error.message },
      } satisfies ErrorBody,
      { status: error.status, headers: error.headers },
    );
  logger.error("transcription stream failed to start", { error });
  return Response.json(
    {
      error: {
        code: "internal",
        message:
          "Something went wrong on the server. Try again, and if it keeps happening, contact the server's admin.",
      },
    } satisfies ErrorBody,
    { status: 500 },
  );
}
