import { HttpError } from "../http/errors.ts";
import type { CircuitBreaker } from "../limits/circuit-breaker.ts";
import type { Lease, Limiter } from "../limits/limiter.ts";
import type { Logger } from "../logger.ts";
import {
  UpstreamAddressError,
  type UpstreamPolicy,
} from "../providers/upstream.ts";
import type { PinnedHost } from "../net/pinned-host.ts";
import type { Admission, Metering } from "../usage/metering.ts";
import {
  ANTHROPIC_VERSION,
  type AiProtocol,
  type AiProviders,
  type ResolvedModel,
} from "./providers.ts";
import {
  estimateInputTokens,
  type TokenUsage,
  UsageMeter,
} from "./usage-meter.ts";

// ---------- Limits ---------- //

/** Replies one account can have in progress at once. */
export const MAX_ACTIVE_REQUESTS = 4;

/** Requests one account can start per minute. */
const REQUESTS_PER_MINUTE = 60;

/** How long to wait for the provider to start answering a streamed request. */
const STREAM_HEADERS_TIMEOUT_MS = 60_000;

/** How long to wait for a whole non-streamed reply to start arriving. */
const PLAIN_HEADERS_TIMEOUT_MS = 10 * 60_000;

/** The longest any one request may run, start to finish. */
const REQUEST_TIMEOUT_MS = 15 * 60_000;

/** Response headers passed back from the provider. Everything else is dropped. */
const PASSED_HEADERS = ["content-type", "retry-after", "request-id"];

/**
 * Request fields that make the provider do paid work outside token usage, or reach other
 * addresses on the server's key: provider-hosted MCP servers, code containers and web search.
 */
const UNMETERED_FIELDS = ["mcp_servers", "container", "web_search_options"];

/** Request headers passed on to Anthropic, besides the ones the gateway sets. */
const ANTHROPIC_PASSED = ["anthropic-beta"];

// ---------- Request checks ---------- //

/**
 * Refuses provider-run tools. Tools the app defines and runs itself (Anthropic custom tools,
 * OpenAI functions) pass; tools the provider runs (web search, code execution, MCP connectors)
 * cost money that tokens don't measure, so the gateway doesn't relay them.
 */
function assertClientTools(body: Record<string, any>): void {
  const tools: unknown[] = Array.isArray(body.tools) ? body.tools : [];
  const providerRun = tools.some((tool) => {
    const type = (tool as { type?: unknown } | null)?.type;
    return type !== undefined && type !== "custom" && type !== "function";
  });
  if (providerRun || UNMETERED_FIELDS.some((field) => field in body))
    throw HttpError.badRequest(
      "This server relays tools the app runs itself, not tools the provider runs (such as web search or code execution). Remove them and try again.",
      "unsupported_tool",
    );
}

// ---------- AiGateway ---------- //

/**
 * The AI gateway (plan §11): a relay between the app's own provider clients and the upstream
 * provider an admin set up. It swaps the public model id for the upstream one, puts the server's
 * key on the request, enforces the plan's entitlement, quota and limits, streams the reply back as
 * it arrives, and meters the tokens.
 *
 * Prompts and replies pass through memory only: nothing is stored, cached or logged. Usage rows
 * hold the model, token count and credits.
 */
export class AiGateway {
  constructor(
    private readonly providers: AiProviders,
    private readonly metering: Metering,
    private readonly limiter: Limiter,
    private readonly breaker: CircuitBreaker,
    private readonly policy: UpstreamPolicy,
    private readonly logger: Logger,
  ) {}

  /** Relays one request in `protocol`'s format for the signed-in `userId`. */
  async relay(
    protocol: AiProtocol,
    userId: string,
    request: Request,
  ): Promise<Response> {
    // Read the request and find the model it names
    const body = (await request.json().catch(() => undefined)) as
      Record<string, any> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw HttpError.badRequest("The request body must be a JSON object.");
    const resolved =
      typeof body.model === "string"
        ? await this.providers.resolve(body.model)
        : null;
    if (!resolved)
      throw HttpError.badRequest(
        "This server doesn't offer that model. Pick one from the list in Settings › AI.",
        "unknown_model",
      );
    if (resolved.protocol !== protocol)
      throw HttpError.badRequest(
        `That model is reached through /api/v1/ai/${resolved.protocol}, not /api/v1/ai/${protocol}.`,
        "wrong_protocol",
      );
    assertClientTools(body);

    // The plan, then the rate, then the provider's health, then a free slot
    const admission = await this.metering.admit(userId, "ai");
    const rate = await this.limiter.hit(
      `ai:rate:${userId}`,
      REQUESTS_PER_MINUTE,
      60_000,
    );
    if (!rate.allowed)
      throw HttpError.tooManyRequests(rate.retryAfterMs / 1000);
    this.assertAvailable(resolved);
    const lease = await this.limiter.acquire(
      `ai:active:${userId}`,
      MAX_ACTIVE_REQUESTS,
    );
    if (!lease)
      throw new HttpError(
        429,
        "too_many_active",
        `You have ${MAX_ACTIVE_REQUESTS} replies in progress. Wait for one to finish, then try again.`,
      );

    // Everything after this point gives the slot back when it's done
    try {
      return await this.forward(resolved, body, request, admission, lease);
    } catch (error) {
      await lease.release();
      throw error;
    }
  }

  /** Sends the request upstream and relays the reply, metering it on the way through. */
  private async forward(
    resolved: ResolvedModel,
    body: Record<string, any>,
    request: Request,
    admission: Admission,
    lease: Lease,
  ): Promise<Response> {
    const { provider, model } = resolved;
    const streaming = body.stream === true;

    // Check the address again at call time, since DNS can change
    let host: PinnedHost;
    try {
      host = await this.policy.check(provider.baseUrl, "http");
    } catch (error) {
      if (error instanceof UpstreamAddressError)
        throw new HttpError(
          502,
          "upstream_unavailable",
          "This server's AI provider address isn't allowed any more. Tell the server's admin.",
        );
      throw error;
    }

    // Cancel upstream when the client goes away, the provider is too slow, or it runs too long
    const timeout = new AbortController();
    const signal = AbortSignal.any([
      request.signal,
      timeout.signal,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ]);
    const headersTimer = setTimeout(
      () => timeout.abort(),
      streaming ? STREAM_HEADERS_TIMEOUT_MS : PLAIN_HEADERS_TIMEOUT_MS,
    );

    // Metered from here on: a request that reached the provider costs something, however it ends
    const meter = UsageMeter.for(
      resolved.protocol,
      streaming,
      estimateInputTokens(body),
    );

    let upstream: Response;
    try {
      upstream = await host.fetch(this.endpoint(resolved, host.url), {
        method: "POST",
        redirect: "manual",
        signal,
        headers: this.headers(resolved, request),
        body: JSON.stringify(this.rewrite(resolved, body, streaming)),
      });
    } catch {
      // A client that went away isn't the provider's fault, but the provider may have worked
      if (request.signal.aborted)
        await this.record(admission, resolved, meter.finish());
      else this.breaker.failed(provider.id);
      throw new HttpError(
        502,
        "upstream_unavailable",
        `${provider.name} couldn't be reached. Try again in a moment.`,
      );
    } finally {
      clearTimeout(headersTimer);
    }

    // The provider refused the server's own key: the admin needs to fix it, not the person
    if (upstream.status === 401 || upstream.status === 403) {
      await upstream.body?.cancel();
      this.breaker.failed(provider.id);
      this.logger.warn("ai provider refused the server's key", {
        providerId: provider.id,
        status: upstream.status,
      });
      throw new HttpError(
        502,
        "upstream_key_refused",
        `${provider.name} turned down this server's key. Tell the server's admin.`,
      );
    }

    // Redirects are never followed, so the provider can't send the request somewhere else
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel();
      this.breaker.failed(provider.id);
      throw new HttpError(
        502,
        "upstream_unavailable",
        `${provider.name} answered with a redirect, which this server doesn't follow. Tell the server's admin.`,
      );
    }

    // Other refusals and errors pass through as the provider sent them, unmetered
    if (!upstream.ok) {
      if (upstream.status >= 500) this.breaker.failed(provider.id);
      else this.breaker.succeeded(provider.id);
      await lease.release();
      return new Response(upstream.body, {
        status: upstream.status,
        headers: this.responseHeaders(upstream, admission),
      });
    }

    // Success: stream the reply back, metering it, and settle up when it ends
    const reader = upstream.body!.getReader();
    let settled = false;
    const settle = async (providerFailed: boolean) => {
      if (settled) return;
      settled = true;
      if (providerFailed) this.breaker.failed(provider.id);
      else this.breaker.succeeded(provider.id);
      await lease.release();
      await this.record(admission, resolved, meter.finish());
    };
    const relayed = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          // Record usage before the reply ends, so the app's next look at usage includes it
          if (done) {
            await settle(false);
            controller.close();
            return;
          }
          meter.feed(value);
          controller.enqueue(value);
        } catch {
          // The provider dropped the stream or it ran too long, unless the client went away
          controller.error(new Error("The reply was interrupted."));
          await settle(!request.signal.aborted);
        }
      },
      async cancel() {
        // The person stopped the reply or went away: stop upstream, meter what was generated
        await reader.cancel().catch(() => undefined);
        await settle(false);
      },
    });
    return new Response(relayed, {
      status: upstream.status,
      headers: this.responseHeaders(upstream, admission),
    });
  }

  // ---------- Helpers ---------- //

  /** Records the tokens one request used against the model's prices. */
  private async record(
    admission: Admission,
    { model }: ResolvedModel,
    tokens: TokenUsage,
  ): Promise<void> {
    await this.metering.record(admission, {
      resource: model.id,
      units: tokens.input + tokens.output,
      credits: Math.ceil(
        (tokens.input * model.inputCreditsPerMTok +
          tokens.output * model.outputCreditsPerMTok) /
          1_000_000,
      ),
    });
  }

  /** Fails fast while the provider's circuit is open. */
  private assertAvailable(resolved: ResolvedModel): void {
    const wait = this.breaker.openFor(resolved.provider.id);
    if (wait > 0)
      throw new HttpError(
        503,
        "upstream_unavailable",
        `${resolved.provider.name} isn't answering right now. Try again in a minute.`,
        { "retry-after": String(Math.ceil(wait / 1000)) },
      );
  }

  /** The upstream address for a request. */
  private endpoint(resolved: ResolvedModel, base: URL): string {
    const root = base.href.replace(/\/+$/, "");
    return resolved.protocol === "anthropic"
      ? `${root}/v1/messages`
      : `${root}/chat/completions`;
  }

  /**
   * Upstream headers: the server's key in the provider's way, and nothing of the client's
   * credentials. Anthropic requests keep the client's API version and beta flags.
   */
  private headers(resolved: ResolvedModel, request: Request): Headers {
    const headers = new Headers({
      "content-type": "application/json",
      accept: request.headers.get("accept") ?? "application/json",
    });
    if (resolved.protocol === "anthropic") {
      headers.set("x-api-key", resolved.apiKey ?? "");
      const version = request.headers.get("anthropic-version");
      headers.set(
        "anthropic-version",
        version && /^\d{4}-\d{2}-\d{2}$/.test(version)
          ? version
          : ANTHROPIC_VERSION,
      );
      for (const name of ANTHROPIC_PASSED) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
    } else if (resolved.apiKey) {
      headers.set("authorization", `Bearer ${resolved.apiKey}`);
    }
    return headers;
  }

  /** The body sent upstream: the upstream model name, and usage asked for on OpenAI streams. */
  private rewrite(
    resolved: ResolvedModel,
    body: Record<string, any>,
    streaming: boolean,
  ): Record<string, any> {
    const rewritten: Record<string, any> = {
      ...body,
      model: resolved.model.upstreamModel,
    };
    if (resolved.protocol === "openai" && streaming)
      rewritten.stream_options = {
        ...(typeof body.stream_options === "object" ? body.stream_options : {}),
        include_usage: true,
      };
    return rewritten;
  }

  /** The provider's useful headers, plus the usage warning when the account is near its limit. */
  private responseHeaders(upstream: Response, admission: Admission): Headers {
    const headers = new Headers({ "cache-control": "no-store" });
    for (const name of PASSED_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    if (admission.warningPercent !== undefined)
      headers.set("x-cilica-usage-warning", String(admission.warningPercent));
    return headers;
  }
}
