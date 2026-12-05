# Gateways, metering, remote tasks and webhooks

This document covers the parts of the server that call out to other services or run work on someone's behalf:

- the **AI gateway** (`src/ai/`), which relays the app's AI requests to an upstream model provider using the server's own key;
- **provider keys and upstream addresses** (`src/providers/`, `src/net/private-address.ts`), shared by the AI gateway and transcription;
- the **transcription relay** (`src/transcription/`), which relays live audio streams and file uploads to a cloud speech-to-text provider;
- **usage metering** (`src/usage/metering.ts`), the ledger behind AI and transcription quotas;
- **remote tasks** (`src/tasks/`), scheduled tasks the server runs in a separate `cilica-task-runner` process while the owner's computers are off;
- **outgoing webhooks** (`src/webhooks/webhooks.ts`).

Related documents: [architecture.md](architecture.md) (roles, services, request pipeline), [auth-and-accounts.md](auth-and-accounts.md) (sessions, devices), [sync-keys-and-sharing.md](sync-keys-and-sharing.md) (spaces, epochs, the key directory that remote tasks read), [admin-and-management.md](admin-and-management.md) (the dashboard and management API that configure everything here), [testing.md](testing.md) and [making-changes.md](making-changes.md).

Design background lives in the app repo: `../client/docs/proposals/server-plan.md` §10 (plans), §11 (server-side services), §12 (remote tasks), §14 (webhooks), §15 (limits and scale); the task-key format in `../client/docs/sync/crypto.md` §9; and the client contract in `../client/docs/sync/server-api.md` (Remote tasks section).

## The rules that hold across this whole area

These are the invariants a change must not break. Each section below repeats the ones specific to it.

1. **Prompts, replies, audio and transcripts are content.** They pass through memory only. They are never written to a database row, a job payload, a cache, a log line or an audit entry. The ledger holds model id, token or second counts, and credits. `test/gateway-privacy.test.ts` enforces this end to end with marker strings at `debug` log level.
2. **Provider keys, runner secrets and webhook secrets are sealed with `SecretBox`** (`src/crypto/secret-box.ts`) and bound to their row (the seal's context string includes the table and id). They are opened only at the moment of use and never returned through any API, only `hasKey` and `keyLast4`.
3. **The server never sees a remote task's plaintext.** The task key arrives sealed to the runner's X25519 key; the server seals it again under the master key at rest and only a runner process can open the inner seal. Results come back sealed to the owner's personal space key.
4. **Never follow redirects** when calling an upstream or a webhook (`redirect: "manual"` everywhere), and **re-check the address at call time**, because DNS can change after an address was saved.
5. **A request admitted within quota always completes**, even if it crosses the limit. Only the next request is refused (plan §11: no surprise cutoff in the middle of a reply or a meeting).
6. **Logs use structured fields.** The logger (`src/logger.ts`) redacts by field name substring (`key`, `token`, `secret`, `authorization`, `body`, `content`, and more), so never put a secret or content in a log message string, and never under a field name that escapes redaction.

## AI gateway

### Purpose

The app already has its own Anthropic and OpenAI-compatible clients. When a person picks "this server" as their AI provider, those clients point at the gateway instead of the provider. The gateway swaps the public model id for the upstream one, puts the server's key on the request, enforces plan, quota and limits, streams the reply back as it arrives, and meters the tokens. Remote task runs use the same gateway with a job token (see [Remote tasks](#remote-tasks)).

There is **no failover between providers**. Each model belongs to exactly one provider (`ai_model.providerId`). When a provider is failing, a per-node circuit breaker makes requests to it fail fast with a 503; nothing retries on another provider.

### Request flow

`AiGateway.relay(protocol, userId, request)` in `src/ai/gateway.ts`:

1. Parse the JSON body. Look up `body.model` with `AiProviders.resolve` (a usable model on an enabled provider that has the key it needs). Unknown model: 400 `unknown_model`. Model on the other protocol: 400 `wrong_protocol`.
2. `assertClientTools`: refuses provider-run tools with 400 `unsupported_tool`. A tool passes only when its `type` is absent, `custom` or `function`. The fields `mcp_servers`, `container` and `web_search_options` are refused too. Provider-run tools cost money that tokens don't measure and can reach other addresses on the server's key.
3. Admission, in this order: `Metering.admit(userId, "ai")` (plan includes `ai`, quota not used up; 402 otherwise), the rate limit (`ai:rate:<userId>`, 60 per minute; 429), the circuit breaker (`breaker.openFor(provider.id)`; 503 with `retry-after`), then a concurrency slot (`ai:active:<userId>`, `MAX_ACTIVE_REQUESTS` = 4; 429 `too_many_active`).
4. `forward`: re-check the provider address with `UpstreamPolicy.check(baseUrl, "http")` (502 `upstream_unavailable` if it is no longer allowed), then call it through the returned `PinnedHost` with `redirect: "manual"`.
   - Endpoint: Anthropic `<base>/v1/messages`; OpenAI-compatible `<base>/chat/completions`.
   - Headers (`headers()`): `content-type`, the client's `accept`, and the server's key: `x-api-key` for Anthropic, `authorization: Bearer` for OpenAI-compatible (only if the provider has a key). Anthropic requests keep the client's `anthropic-version` if it looks like a date, otherwise `ANTHROPIC_VERSION` from `src/ai/providers.ts`, plus `anthropic-beta`. No other client header, and none of the client's credentials, goes upstream.
   - Body (`rewrite()`): the client's body with `model` replaced by `upstreamModel`; OpenAI streams also get `stream_options.include_usage = true` so the last chunk carries usage.
5. Handle the upstream response:
   - Network error: 502, counts as a breaker failure unless the client went away.
   - 401/403: 502 `upstream_key_refused` ("Tell the server's admin"), breaker failure, logged as a warning with `providerId` and `status` only.
   - 3xx: 502, breaker failure (redirects are never followed).
   - Other non-2xx: passed through to the client as the provider sent it, unmetered; 5xx counts as a breaker failure.
   - 2xx: the body is relayed through a `ReadableStream` that feeds every chunk to a `UsageMeter`. When the stream ends, is cancelled by the client, or errors, `settle()` runs once: it updates the breaker, releases the slot, and records usage with `Metering.record`.
6. Response headers: only `content-type`, `retry-after` and `request-id` from upstream, plus `cache-control: no-store` and, when the account is at 80% or more of its quota, `x-cilica-usage-warning: <percent>`.

Timeouts: 60 s for a streamed reply to start (`STREAM_HEADERS_TIMEOUT_MS`), 10 minutes for a non-streamed reply to start, 15 minutes for the whole request. The upstream request is also aborted when the client disconnects (`request.signal`). Bun's 10 s idle timeout is lifted for requests under `/api/v1/ai/` and `/api/v1/transcribe/` (`WAITS_ON_PROVIDER` in `src/main.ts`), so a slow first token or a long pause doesn't cut the reply off; these timeouts bound them instead.

### Metering a reply

`src/ai/usage-meter.ts`, class `UsageMeter` with `AnthropicMeter` and `OpenAiMeter`:

- Streams are read one SSE line at a time; only the unfinished line is held. A non-streamed reply is held until it ends, parsed, then dropped.
- Anthropic: input = `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` from `message_start` (or the whole reply's `usage`); output from the last `message_delta`.
- OpenAI: `prompt_tokens` and `completion_tokens` from `usage`.
- If a reply is cut off before the provider reports usage (the person pressed stop, or the connection dropped), output is estimated as streamed characters / 4, and input, for either protocol, from `estimateInputTokens(body)`: the characters of the system prompt, message text, tool calls and results, and tool definitions, / 4, at least 1 (images aren't counted). That covers an Anthropic stream stopped before `message_start`, and a request the client abandons before the provider's reply even starts (the fetch is aborted with `request.signal`; only input is billed then). Every request that reached the provider is therefore metered, and stopping a reply is not free, because providers bill for what they generated.
- Credits: `ceil((input * inputCreditsPerMTok + output * outputCreditsPerMTok) / 1_000_000)`, recorded with `resource` = public model id and `units` = input + output tokens (`AiGateway.record`).

Usage is recorded before the stream closes, so the app's next look at usage already includes it.

### Code map

| File                            | What it holds                                                                                                                                                                                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/ai/routes.ts`              | `aiRoutes`: the client routes, the `apiKeyAsBearer` middleware, the 32 MiB body limit.                                                                                                                                                                                       |
| `src/ai/gateway.ts`             | `AiGateway`: admission, forwarding, streaming relay, settlement. Limits as constants at the top.                                                                                                                                                                             |
| `src/ai/usage-meter.ts`         | `UsageMeter` and its per-protocol subclasses, `estimateInputTokens`.                                                                                                                                                                                                         |
| `src/ai/providers.ts`           | `AiProviders`: provider and model CRUD (audited), `resolve`, `publicModels`, `feature()` for the capabilities document, the per-node cache. Input schemas `aiProviderInputSchema`, `aiModelInputSchema` and friends. `PROTOCOL_OF`, `DEFAULT_BASE_URL`, `ANTHROPIC_VERSION`. |
| `src/limits/circuit-breaker.ts` | `CircuitBreaker`, shared with transcription.                                                                                                                                                                                                                                 |
| `src/limits/limiter.ts`         | `Limiter` (`LocalLimiter` in memory, `ValkeyLimiter` when `VALKEY_URL` is set).                                                                                                                                                                                              |

### Data

`src/db/schema/gateways.ts`:

- `ai_provider`: `id`, `kind` (`anthropic`, `openai_compat`, `ollama`), `name`, `baseUrl` (Anthropic: the API root; others: the root ending in `/v1`), `apiKey` (sealed, nullable), `enabled`, `createdAt`.
- `ai_model`: `id` (the public model id clients send, a text primary key), `providerId` (cascade delete), `upstreamModel`, `displayName`, `inputCreditsPerMTok`, `outputCreditsPerMTok`, `contextWindow`, `enabled`, `sortOrder`.

Defaults: an empty `baseUrl` becomes `https://api.anthropic.com` for Anthropic and `http://localhost:11434/v1` for Ollama; `openai_compat` must have one. Anthropic providers need a key; the others may have none. A model is offered only if it is enabled and its provider is enabled and has the key it needs (`AiProviders.current`).

`AiProviders` caches the usable providers and models per node for `CACHE_MS` = 5 s, reading from the replica (`db.reader`). A change made on one node invalidates that node's cache immediately; other nodes pick it up within 5 s.

### Routes and surfaces

Client routes (mounted at `/api/v1` before the other API routes, so `x-api-key` is read first). Auth is `requireDeviceOrJob` from `src/tasks/routes.ts`: a session (`Authorization: Bearer <session token>`, or the same token in `x-api-key`, which `apiKeyAsBearer` moves to `authorization` and then deletes) plus `X-Cilica-Device`, or a remote task's job token.

| Route                                        | What                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| `GET /api/v1/ai/models`                      | Every model on offer: `{ models: [{ id, displayName, protocol, contextWindow }] }`. |
| `GET /api/v1/ai/anthropic/v1/models`         | The same, in Anthropic's list format, Anthropic models only.                        |
| `POST /api/v1/ai/anthropic/v1/messages`      | Anthropic Messages relay.                                                           |
| `GET /api/v1/ai/openai/v1/models`            | OpenAI list format, OpenAI-protocol models (OpenAI-compatible and Ollama).          |
| `POST /api/v1/ai/openai/v1/chat/completions` | Chat Completions relay.                                                             |

The capabilities document's `ai` entry comes from `AiProviders.feature()`: the models on offer, or absent when there are none. Admin operations (served at both `/api/manage/v1` and `/api/admin`, defined in `src/manage/operations/providers.ts`): `GET/POST /ai/providers`, `PATCH/DELETE /ai/providers/:id`, `PUT /ai/providers/:id/key`, `POST /ai/providers/:id/test`, `POST /ai/models`, `PATCH/DELETE /ai/models/:id`. Reading needs `settings:read`, changes need `settings:write`. See [admin-and-management.md](admin-and-management.md).

### Security and privacy

- Prompts and replies are never stored, cached or logged. `ResolvedModel` holds the opened key: never log it or pass it to anything but the upstream request.
- The client's own credentials never travel upstream; `x-api-key` is deleted from the incoming request after it is turned into `authorization`.
- Only three response headers come back from upstream, so a provider can't set cookies or other headers on the server's origin.
- The audit log never contains a key: `setProviderKey` audits `ai_provider.set_key` / `ai_provider.remove_key` with no value.

### Settings, env vars and entitlements

- Entitlement feature `ai`; quota `aiCreditsPerMonth` (credits; leave it out for unlimited). See [Usage metering](#usage-metering).
- `CILICA_PROVIDERS_ALLOW_PRIVATE` (default `true`) decides whether provider addresses may be on private networks. See [Provider keys and upstream addresses](#provider-keys-and-upstream-addresses).
- `VALKEY_URL` switches rate and concurrency limits from per-node memory to Valkey, so they hold across nodes.
- Fixed limits in code: 60 requests per minute and 4 in progress per account, 32 MiB request body, the timeouts above, and breaker threshold 5 failures with a 30 s cool-down.

### Tests

`test/ai-gateway.test.ts` (relays for both protocols, `x-api-key` sign-in, tool refusal, metering stopped replies (also before any usage arrives, and abandoned plain replies), the input estimate, key refusal, plan and quota refusals, crossing the allowance mid-reply, usage warning header, concurrency cap, circuit breaker, usage through the management API), `test/providers.test.ts` (provider and model admin, sealed keys, connection test, address and key validation, cascade delete), `test/gateway-privacy.test.ts`. Fake providers are in `test/support/upstreams.ts` (`fakeAi`).

### Making changes

- **Add a provider kind.** Add it to `AI_PROVIDER_KINDS` in `src/db/schema/gateways.ts` (it mirrors the app's `ProviderKind`; generate a migration), map it in `PROTOCOL_OF`, and set `DEFAULT_BASE_URL` / `NEEDS_KEY` if they apply. A kind that speaks a third protocol needs a new `AiProtocol`, a route in `routes.ts`, endpoint/header/rewrite branches in `AiGateway`, and a `UsageMeter` subclass.
- **Accept a new request field.** If the field makes the provider do paid work that tokens don't measure, or reach another address, add it to `UNMETERED_FIELDS`. To pass a new request header upstream, add it explicitly (as `ANTHROPIC_PASSED` does); never forward client headers wholesale.
- **Pass a new response header back.** Add it to `PASSED_HEADERS` only if it can't be used to set state on the server's origin.
- **Change limits.** They are constants at the top of `gateway.ts`. `MAX_ACTIVE_REQUESTS` is exported because tests use it.
- Every code path after the slot is acquired must release it exactly once. `relay` releases on a thrown error; `forward` releases on pass-through errors and in `settle()`. Keep that shape.
- Don't add a log line with the request or response body. If you need to debug, log `providerId`, `status` and sizes.

## Provider keys and upstream addresses

### Purpose

Admins set up AI and transcription providers with an address and an API key. `src/providers/` holds the two pieces both kinds share: sealing keys at rest (`ProviderKeys`) and deciding which addresses the server may call (`UpstreamPolicy`).

### How it works

`ProviderKeys` (`src/providers/provider-keys.ts`) wraps `SecretBox` with the context `ai-provider:<id>` or `transcription-provider:<id>`, so a sealed key copied into another row won't open. `view()` returns `{ hasKey, keyLast4 }`; `keyLast4` is `null` for keys shorter than 12 characters. `testWithGet(url, headers, name)` does a cheap authenticated GET (10 s timeout, no redirects) and returns a `ConnectionTest` with a message written for the admin.

`UpstreamPolicy.check(address, transport)` (`src/providers/upstream.ts`) runs when an address is saved and again on every call. `transport` is `http` (AI, file transcription) or `ws` (streams).

1. The URL must parse and carry no user name, password, query or fragment.
2. The scheme must be `https:`/`wss:` or `http:`/`ws:`.
3. With `allowPrivate` on and a secure scheme, the address is accepted without a lookup.
4. Otherwise `resolveHost(url)` resolves the host. Unresolved hosts are refused. Private hosts are refused unless `allowPrivate` is on. Public hosts must use the secure scheme. Plain `http`/`ws` is accepted only on private hosts.
5. It returns a `PinnedHost` (`src/net/pinned-host.ts`) for the address and the IP it resolved. Callers make the request through it (`fetch`, `webSocket`), which connects to that IP with the host name in the `Host` header and, over TLS, as the server name, and refuses any other host, port or scheme.

Violations throw `UpstreamAddressError`, whose message is for the admin. At save time it becomes a 400 `invalid_provider`; at call time a 502 `upstream_unavailable`.

`reachOf` (`src/net/private-address.ts`) resolves with `Bun.dns.lookup` (literal IPs skip the lookup) and returns `private` if **any** address is private by `isPrivateAddress`: 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16 (cloud metadata), 100.64/10, 0/8, `fc00::/7` or `fe80::/10`. An IPv6 address that carries an IPv4 one is judged by that IPv4 address, in any spelling (URLs turn `[::ffff:127.0.0.1]` into `[::ffff:7f00:1]`): IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96` (which covers `::1` and `::`), NAT64 `64:ff9b::/96` and 6to4 `2002::/16`. Local-use NAT64 `64:ff9b:1::/48` and Teredo `2001::/32`, whose targets the address doesn't show, count as private, as does anything that doesn't parse. Webhooks use the same function.

### Security and privacy

- Callers must never follow redirects (the policy can't check where a redirect points).
- The check is repeated at call time because DNS can change, and the call goes to the IP the check resolved, so a second DNS answer can't send it elsewhere (DNS rebinding). Bun checks the certificate against the TLS server name, which stays the host name.
- Keys are opened only when a request goes upstream or a connection test runs.

### Settings

`CILICA_PROVIDERS_ALLOW_PRIVATE` (default `true`, read in `src/config.ts` and passed to `UpstreamPolicy` in `src/services.ts`). It defaults to on because self-hosters often run Ollama or a transcription server next to Cilica. Cilica Cloud should set it to `false`.

### Tests

`test/providers.test.ts` ("bad addresses and missing keys are refused with a reason", sealed keys never returned).

### Making changes

- A new kind of upstream (say, an embeddings provider) should reuse `ProviderKeys` (add its table to the `table` union, which sets the seal context) and `UpstreamPolicy`, and must check the address on save and on every call.
- Changing the seal context of an existing table makes every stored key unreadable. Don't, or migrate the keys by re-sealing.

## Transcription relay

### Purpose

Cloud transcription through the server. The app keeps speaking each provider's own protocol exactly as it does with its own key; the relay puts the server's key on the connection, checks plan and quota when a stream starts, caps open streams, and meters seconds of audio. Audio and transcripts pass through memory only.

Exactly one enabled provider is the default (a partial unique index, `transcription_provider_single_default`), and that is where everyone's audio goes. The capabilities document names it so the app can show it in its consent text.

### Transports and dialects

`src/transcription/dialects.ts`:

- **Streaming** (`transportOf(kind) === "stream"`): `soniox`, `deepgram`, `assemblyai`. Each has a `StreamDialect`: its default `wss://` address, the client query parameters allowed through (anything else is dropped), the parameter that picks the model when the admin fixes one, how the key goes on the connection (`authorization: Bearer`, `Token`, or the bare key for AssemblyAI), an optional `firstMessage` rewrite, and a `probe` used by connection tests.
  - Soniox takes its settings in the first text message. `firstMessage` replaces any `api_key` in it with the server's key and sets `model` when the admin fixed one.
- **File** (`"file"`): `openai` (default address `https://api.openai.com/v1`, default model `OPENAI_DEFAULT_MODEL`) and `openai_compat` (address and model required). One multipart upload per utterance to `<base>/audio/transcriptions`. Only the form fields in `FILE_FIELDS` (`language`, `prompt`, `response_format`, `temperature`) pass; `model` is always the server's choice and the file is renamed `audio.wav`.

### Stream flow

1. The device calls `POST /api/v1/transcribe/ticket`. `TranscriptionRelay.ticket` checks that the default provider streams, admits the account (`Metering.admit(userId, "transcription")`), counts a request (`transcription:rate:<userId>`, 120 per minute) and issues a ticket from `Tickets` (`src/crypto/tickets.ts`): HMAC-signed with a key derived from the master key for `transcription-tickets`, valid 60 s, holding `userId`, `deviceId` and the session that asked (`sessionId`). The response also carries `protocol` (the provider kind), the provider's `name` and `model`, and `usageWarningPercent`. Checking here means the app hears about plan or quota problems before it starts recording.
2. The app opens a WebSocket at `/api/v1/transcribe/stream`, with the ticket in the `ticket` query parameter (browsers) or in `Authorization` as `Bearer`, `Token` or bare (whatever the app's engine already sends its key in). `SocketRouter` (`src/http/sockets.ts`) sends it to `TranscriptionRelay.upgrade`.
3. `upgrade` redeems the ticket (single use: a second connection with it is refused), checks the device is still signed in with the session that asked for it (`Keys.stillSignedIn`; 401 "This device was signed out…" otherwise), admits again, takes slots (`acquire`: breaker check, the account's slot `transcription:active:<userId>` with `MAX_ACTIVE_STREAMS` = 2, one per channel of a call, and the provider slot `transcription:provider:<id>` when `maxConcurrent` is set), re-checks the address, and **connects upstream before upgrading the client**. Any refusal is therefore an ordinary JSON HTTP error (`refusal()`). Upstream handshake errors with 401/403 become 502 `upstream_key_refused`; others 502 `upstream_unavailable`; 10 s connect timeout.
4. Once both sides are open, frames are relayed byte for byte. Provider messages that arrive before the client socket opens are held in `early` and delivered first. If the provider falls behind by more than 8 MiB of buffered audio, the stream ends with 1011.
5. **A stream lasts only as long as its device's session.** The relay listens on the realtime hub (`hub.onControl`), so a session that ends (`{ sessionId }`: sign-out, revocation, suspension, password reset or change) or a removed device (`{ deviceId }`) closes its streams on every node with 4403 "This device was signed out". In case a control message is lost, a stream also checks `Keys.stillSignedIn` again on the first client frame after every 30 s (`SIGNED_IN_CHECK_MS`; audio arrives too often to check every frame), and closes the same way. The seconds up to then are metered as usual.
6. `finish()` runs once when either side closes or errors, or the node drains (1001 "Server restarting"; the app reconnects to another node). It closes both sides, passes on the provider's close code when it is a valid one (otherwise 1011), releases the slots and records wall-clock seconds, rounded up.

### File flow

`TranscriptionRelay.transcribeFile` for `POST /api/v1/transcribe/file` (25 MiB body limit): admit, count a request, take slots, rebuild the form, send it with the server's key (`authorization: Bearer`, 120 s timeout, no redirects). 401/403 from upstream becomes 502 `upstream_key_refused`; a 3xx becomes 502; other statuses pass through with the provider's body. On success it meters the provider's reported duration (`usage.seconds` when `usage.type === "duration"`, or `duration`), or else an estimate from the file, at least 1 s (`estimateSeconds`). Uncompressed WAV (PCM, float, A-law, µ-law, extensible) is measured from the bytes after its `data` chunk header at the slowest byte rate its `fmt ` fields give (sample rate × channels × sample size, sample rate × block size, the stated byte rate; capped at 48 kHz stereo 32-bit), so a header field that lies can only raise the bill, and the `data` chunk's stated size is ignored. The chunks are found by walking the first 4 KiB, not at fixed offsets. Anything else, compressed WAV included, is estimated at 16 000 bytes/s.

The wrong endpoint for the provider's transport gives 409 `wrong_transport`. No usable default provider gives 503 `not_set_up` ("Choose another engine in Settings › Transcription").

### Metering

`charge(perHour, seconds)`: `units` = seconds, `credits` = `ceil(seconds * creditsPerHour / 3600)`, `resource` = provider id. The quota (`transcriptionSecondsPerMonth`) is measured in units (seconds), not credits. Credits are recorded for billing only.

### Code map

| File                             | What it holds                                                                                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/transcription/routes.ts`    | `transcriptionRoutes`: `/ticket` and `/file` (session plus registered device).                                                                                                                          |
| `src/transcription/relay.ts`     | `TranscriptionRelay`: tickets, `upgrade`, socket `handlers`, `transcribeFile`, `drain`, limits.                                                                                                         |
| `src/transcription/dialects.ts`  | `STREAM_DIALECTS`, `streamTarget`, `transportOf`, `hasLiveSpeakers`, file constants.                                                                                                                    |
| `src/transcription/providers.ts` | `TranscriptionProviders`: CRUD (audited), the single default, `active()` (cached 5 s), `feature()`, connection tests (`probeStream` opens a stream and ends it at once; file providers list `/models`). |
| `src/http/sockets.ts`            | `SocketRouter`, which routes `/api/v1/transcribe/stream` and `/api/v1/realtime` upgrades.                                                                                                               |
| `src/crypto/tickets.ts`          | `Tickets`, shared with realtime (each purpose derives its own key).                                                                                                                                     |

### Data

`transcription_provider` (`src/db/schema/gateways.ts`): `id`, `kind`, `name`, `baseUrl` (empty uses the service's standard address), `apiKey` (sealed), `model` (empty lets the client choose for streams, or uses the default for OpenAI), `enabled`, `isDefault`, `creditsPerHour` (empty records no credits), `maxConcurrent` (empty is no cap; keep it below the provider's own limit), `createdAt`. The first provider created becomes the default; setting `isDefault` on another moves it in the same transaction.

### Routes and surfaces

- `POST /api/v1/transcribe/ticket`, `POST /api/v1/transcribe/file` (session and `X-Cilica-Device`).
- WebSocket `/api/v1/transcribe/stream` (ticket only). It is upgraded only on nodes with the `realtime` role (`src/main.ts`).
- Capabilities `transcription` entry: `{ provider, protocol, transport, liveSpeakers }`, or absent when no default provider is usable.
- Admin operations in `src/manage/operations/providers.ts`: `GET/POST /transcription/providers`, `PATCH/DELETE /transcription/providers/:id`, `PUT /transcription/providers/:id/key`, `POST /transcription/providers/:id/test` (`settings:read` / `settings:write`).

### Security and privacy

- Audio and transcripts are never written, cached or logged. `TranscriptionConnection` and `ActiveProvider` hold the opened key; never log them.
- Only the dialect's allowed query parameters reach the provider, so a client can't add parameters to the server's account.
- A stream that starts within quota is never cut off when it runs over.
- Removing a provider doesn't end streams already open; they run until they close.

### Settings, env vars and entitlements

- Entitlement feature `transcription`; quota `transcriptionSecondsPerMonth`.
- `CILICA_PROVIDERS_ALLOW_PRIVATE` (see above). Streams are checked with the `ws` transport, so a public stream address must be `wss://`.
- Per-provider settings: `creditsPerHour`, `maxConcurrent`, `model`.
- Fixed limits in code: 2 streams per account, 120 tickets or files per minute, 10 s connect, 120 s per file, 25 MiB per file, 8 MiB buffered.

### Tests

`test/transcription.test.ts` (Soniox relay and metering, query filtering and key header, per-account and provider caps, forged tickets and plan/quota refusals, not cutting off over-quota streams, sign-out closing a stream and refusing a ticket from an ended session, the periodic signed-in check, no provider, file relay with reported duration, transport mismatch, the duration billed from forged WAV headers), `test/providers.test.ts` (transcription provider admin, default handling, stream probe), `test/gateway-privacy.test.ts`. Fakes: `fakeStreamingStt`, `fakeFileStt` and `wav` in `test/support/upstreams.ts`.

### Making changes

- **Add a streaming provider.** Add the kind to `TRANSCRIPTION_PROVIDER_KINDS` (mirrors the app's cloud `SttEngine`s; generate a migration) and a `StreamDialect` to `STREAM_DIALECTS`. List only the query parameters the app actually sends. If the provider takes settings or a key in a message, implement `firstMessage`. Write a `probe` that configures and ends a stream at once.
- **Add a file provider.** It must speak OpenAI's `/audio/transcriptions`. Otherwise `transcribeFile` needs a branch per kind.
- Leases from `acquire` must be released on every path; `upgrade` releases them when it fails and `finish()` releases them when a stream ends.
- `finish()` must stay idempotent (`data.finished`), since both sockets' close and error events call it.

## Usage metering

### Purpose

`Metering` (`src/usage/metering.ts`) is the ledger for metered features (`METERED_FEATURES` = `ai`, `transcription`). Quotas are checked against it, the app and dashboard show it, and an outside billing service reads it through the management API. It holds what was used and what it cost, never content.

### How it works

- **Periods** are calendar months in UTC (`periodOf`, key `2026-11`).
- **`admit(userId, feature)`** reads the account's entitlements (`Entitlements.forUser`, see [admin-and-management.md](admin-and-management.md)). The plan must include the feature (else 402 `not_included`, with copy pointing at the account page or another provider in Settings). If the quota (`aiCreditsPerMonth` measured in credits, `transcriptionSecondsPerMonth` measured in units) is set and used up, it throws 402 `quota_exceeded` with the renewal date. It returns an `Admission` carrying the period, quota and `warningPercent` (set at 80% or more).
- **`record(admission, { resource, units, credits })`** inserts a `usage_event` row, then announces each threshold (80, 100) this request crossed by inserting into `usage_threshold` with `ON CONFLICT DO NOTHING`, and emits `usage.threshold_reached` only if the insert won. So the webhook goes out once per account, feature, period and threshold even when requests race. `record` never throws (the person already has their reply); failures are logged with `feature` and `error` only.
- **`summary(userId, period?)`** returns `{ period, aiCredits, transcriptionSeconds }` for the account's `/api/v1/me` response and the management API.
- **`ensurePartitions(monthsAhead = 3)`** creates monthly partitions `usage_event_yYYYYmMM`. Housekeeping runs it daily at 03:41 UTC (`housekeeping.usagePartitions` in `src/jobs/housekeeping.ts`). If rows for a month already sit in the default partition, creation fails and is logged for an operator to fix.

The quota check and the recording are not atomic: concurrent requests admitted just under the limit can all complete. That is by design (rule 5 above).

### Data

- `usage_event`: `id` (UUIDv7), `userId` (cascade delete), `feature`, `resource` (public model id for AI, provider id for transcription), `units` (tokens or seconds), `credits`, `at`. Primary key `(id, at)`; index on `(userId, feature, at)`. Range-partitioned by month in the migration.
- `usage_threshold`: `(userId, feature, period, percent)` primary key, `createdAt`.

### Surfaces

- `GET /api/v1/me` includes `usage` (see `src/account/routes.ts`).
- Management operations `GET /accounts/:id/usage` and `GET /usage` (scope `usage:read`), see [admin-and-management.md](admin-and-management.md).
- Webhook `usage.threshold_reached` with `{ accountId, feature, period, percent, used, quota }`.
- Response header `x-cilica-usage-warning` (AI and transcription files) and `usageWarningPercent` in stream tickets.

### Tests

`test/metering.test.ts` (periods, partitions), and the plan and quota cases in `test/ai-gateway.test.ts` and `test/transcription.test.ts`.

### Making changes

- **Add a metered feature.** Add it to `METERED_FEATURES` (migration), to `QUOTA` (which quota, and whether it is measured in `credits` or `units`) and `COPY` in `metering.ts`, add the quota to `quotasSchema` and the feature to `featuresSchema` in `src/plans/plan-admin.ts`, and extend `UsageSummary`.
- Never put content, prompts or file names in `resource`. It is an id.
- `ensurePartitions` builds raw SQL from numbers only. Keep it that way.

## Remote tasks

### Purpose

A person can let a scheduled task run on the server while their computers are off (plan §12). The server can't read the task. It holds the task key sealed to the runner, the schedule the owner told it, and a scope tag the runner checks the task against. At the scheduled time the server starts a separate Rust process, `cilica-task-runner` (built from the app repo's `crates/runner`), which opens the task key, reads the owner's personal space through `/api/v1/runner/*`, uses the AI gateway as the owner, and returns a result sealed to the owner. One of the owner's devices later collects the result and writes it into their notes.

### Availability

`RemoteTasks.offered()` is true only when all of these hold:

1. the `remoteTasks.enabled` setting is on;
2. there is an active runner key;
3. the AI gateway offers at least one model (`aiProviders.feature() !== null`, wired in `src/services.ts`);
4. at least one `runner_node` row has a `version` and was seen in the last 3 minutes (`HEALTHY_FOR_MS`).

An account may use it when `includesServerRuns(features)` holds: the plan has **both** `remoteTasks` and `ai`. The quota `remoteTasks` caps how many tasks an account has on the server (leave it out for unlimited). The capabilities document's `remoteTasks` entry is `{}` while offered.

### The runner process model

`RunnerBinary` (`src/tasks/runner-binary.ts`):

- Located by `RunnerBinary.locate`: `CILICA_TASK_RUNNER` if set, otherwise `cilica-task-runner` next to the server executable (compiled binary, Docker image), otherwise none and remote tasks stay off.
- Started with `Bun.spawn` for each call, with **an empty environment** (`env: {}`, so it never sees the master key or database URL), stderr ignored, and the job written to **stdin**. No secret ever goes in arguments, the environment or a file.
- It answers with **one JSON line on stdout**; the server takes the last line. A non-zero exit or empty output raises `RunnerUnavailable`.
- Subcommands: `version` (must report `protocol` equal to `RUNNER_PROTOCOL` = 1), `keygen` (a new identity), `run` (one job). The process is killed after the timeout or when the queue's abort signal fires (server shutting down).
- `run` output (`RunnerOutput`): `outcome` (`succeeded`, `failed`, `refused`, `retry`), `code` (a short machine code, never content), `envelope` (the sealed result, base64url) and `epoch`.

The job written to stdin (built in `TaskRunnerWorker.run`): `v: 1`, `server` (the API address the runner calls), `token` (job token), `runId`, `taskId`, `accountId`, `spaceId` (personal space), `runner { id, keyId, identity }` (the opened runner secret), `sealedKey` (the task key, with the master-key seal removed but still sealed to the runner), `scopeTag`, `directory` (the owner's key directory from `keyDirectoryJson`), and `model`.

### Runner keys

`RunnerKeys` (`src/tasks/runner-keys.ts`) and the `runner_key` table hold the runner's identity (crypto.md §9): an X25519 key that task keys are sealed to and an Ed25519 key that signs results. `keygen` output is sealed at once with `SecretBox` under the context `runner-key:<id>` (`sealedSecret` = `sign_seed || enc_secret`). The public halves (`encPk`, `signPk`, `keyId` as 16 hex digits) are published at `GET /api/v1/tasks/runner` for clients to pin.

- **First key.** Each tasks node's heartbeat calls `ensure()` when the binary is healthy. A Postgres advisory lock (`CREATE_LOCK`) makes sure only one node inserts the first key.
- **Rotation.** `rotate()` (management API `POST /remote-tasks/runner-key/rotate`, scope `jobs:write`, audited as `remote_tasks.runner_key.rotate`) retires the active key, inserts a new one, and marks every task sealed to the old key `runner_key_changed`. Those tasks wait until their owners hand over a new task key.
- `secret(id)` opens the secret only while the key is active, only to hand to one runner process.

### Handing over a task

`PUT /api/v1/tasks/remote/:id` → `RemoteTasks.register` with `registerSchema`: `runnerId`, `runnerKeyId`, `sealedKey` (base64url, up to 64 KiB), `keyEpoch`, `scopeTag` (32 bytes), `schedule`, `timeZone` (IANA, checked with `Intl`), `model` (optional gateway model id).

Checks, in order: the plan includes server runs (402 `not_included`); the server offers tasks (503 `remote_tasks_unavailable`); the key was sealed to the active runner key (409 `runner_key_changed`); `keyEpoch` equals the personal space's current epoch (409 `key_outdated`); the task isn't someone else's (404); and the `remoteTasks` quota, counting only new tasks (402 `quota_exceeded`). The device's sealed key is then sealed again with `SecretBox` under `remote-task-key:<taskId>` and upserted with a fresh `nextRunAt`. Registering again replaces the key and clears any `reason`.

`PATCH` (`rescheduleSchema`) changes only the schedule. `DELETE` destroys the key by deleting the row. Queued runs then find no task and fail with `task_gone`.

### Schedules and jitter

`RemoteScheduler` (`src/tasks/schedule.ts`) works out the next time the way the app does in `crates/scheduler/src/schedule.rs`, so both agree:

- `daily { hour, minute }`, `weekly { weekday (0 = Monday), hour, minute }`, `every_n_days { days (1–365), hour, minute }`, wall-clock in `timeZone`.
- Times stay put across daylight saving changes. A time skipped by a change moves to the first valid minute after it; a time that happens twice is taken the first time.
- `every_n_days` counts from `lastScheduledAt` when that still lies ahead, otherwise from the next time of day. There is no backlog.
- `jitter()` adds a random 0–5 minutes (`JITTER_MS`) so a fleet doesn't start at once. `nextRunAt` already includes jitter. `scheduledFor` on the run (and `lastScheduledAt`) is that jittered time.

### Dispatch, runs and retries

`TaskRunnerWorker` (`src/tasks/task-runner-worker.ts`) runs on nodes with the `tasks` role (`src/main.ts`). It registers three queues on the Postgres job queue (`src/jobs/queue.ts`, see [architecture.md](architecture.md)):

| Queue                   | When                                                                                            | What         |
| ----------------------- | ----------------------------------------------------------------------------------------------- | ------------ |
| `remote-tasks.dispatch` | cron `* * * * *`, concurrency 1                                                                 | `dispatch()` |
| `remote-tasks.run`      | one job per run; concurrency from `remoteTasks.concurrency`; lease 2 min, renewed while running | `run()`      |
| `remote-tasks.cleanup`  | cron `37 * * * *`                                                                               | `cleanup()`  |

It also writes a heartbeat to `runner_node` (`hostname:pid`, binary version or problem, runs in progress) every 60 s, and deletes its row on stop.

**`dispatch(now)`** locks up to 200 due tasks (`next_run_at <= now`, `FOR UPDATE OF t SKIP LOCKED`, so several dispatchers never start the same task). For each:

- It works out a `reason` the task can't run: `plan_lapsed` if the plan no longer includes server runs (a stored `plan_lapsed` clears itself when the plan comes back), otherwise a stored reason, `runner_key_changed` if its runner key is retired, or `space_key_rotated` if `keyEpoch` is older than the personal space's epoch. A task with a reason is skipped. Its `next_run_at` moves on and the reason is stored, so the owner's devices can see why.
- If a run of the task is still queued or running (Run now, or a slow run), this turn is skipped.
- Otherwise it inserts a `remote_task_run` (`queued`, `scheduled_for`) and a job with dedupe key `<taskId>:<scheduledFor ISO>` (`ON CONFLICT DO NOTHING`, so one run per scheduled time), fairness key = the owner's id, and `max_attempts` = `RUN_ATTEMPTS` (3).
- In every case `next_run_at` is recomputed **from now**, so runs missed while the server was down are not made up.

**`run(job, signal)`**:

1. Load the run. Skip it if it is gone or already finished.
2. No task: finish `failed` `task_gone`. Plan no longer includes server runs: set `plan_lapsed`, **delete the run** (no failure reported), return. Runner key changed: set `runner_key_changed`, finish `failed`. No personal space: finish `failed` `key_refused`.
3. Mark it `running`, issue a job token that expires `maxRunMinutes + 1 minute` from now, build the job and call `binary.run(input, maxRunMinutes, signal)`.
4. Handle the outcome:
   - `succeeded` keeps the envelope. `failed` is stored with the runner's `code`, or `task_failed` when it gives none.
   - `refused`: `key_outdated` sets `space_key_rotated` on the task. The codes in `DESTROYS_KEY` (`task_off`, `task_gone`, `scope_changed`, `wrong_runner`, `key_refused`, `unsupported_job`) delete the task row. The run is finished `failed` with the code.
   - `retry`, or the binary couldn't run (`runner_unavailable`): before the last attempt, set the run back to `queued` and throw so the queue retries with backoff. On the last attempt, finish `failed`.
   - Timed out (`RunnerUnavailable("timed_out")`): finish `failed` `timed_out` with no retry.
5. The queue calls `run` through `attempt`: on the last attempt, an error `run` didn't expect (a database error, say) finishes the run `failed` `server_error` instead of leaving it `queued` and blocking the task.
6. `finish()` writes status, `errorCode`, `finishedAt` and the envelope. For failures it emits the webhook `remote_task.run_failed` with `{ accountId, taskId, runId, code }`.

It logs only `runId`, `outcome` and `code`.

**Run now.** `POST /api/v1/tasks/remote/:id/run` → `RemoteTasks.runNow`. It checks the plan (402 `plan_paused`) and that the task's status is `active` (409 `needs_key`). Then, in a transaction holding `FOR UPDATE` on the task row (so the dispatcher can't slip a run in between), it refuses if a run is queued or running (409 `run_in_progress`). Otherwise it inserts a queued run and a job (dedupe key `<taskId>:now:<runId>`). It returns 202 `{ runId, status: "queued" }`. The run is metered, collected and reported like a scheduled one.

### The runner's API and job tokens

`JobTokens` (`src/tasks/job-tokens.ts`): `cilica-run.<base64url JSON claims>.<HMAC hex>`, with an HMAC key derived from the master key for `task-runner-job-token`. Claims are `userId`, `runId`, `taskId`, `runnerId` and `expiresAt`. The prefix lets auth middleware tell a job token from a session token.

`requireJobToken` (`src/tasks/routes.ts`) accepts `Authorization: Bearer cilica-run.…` with `X-Cilica-Device: <runnerId>`. It reads the claims, then `RemoteTasks.jobScope`, which honours the token only while its run's status is `running` and its user and task match. It sets `job` and `spaceId` (the owner's personal space).

| Route                                      | What                                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/runner/changes?since=&limit=` | Changes in the owner's personal space, protobuf like the sync API (`services.sync.changes`).                                                                              |
| `GET /api/v1/runner/docs/:doc?after=`      | A note's log, only if the note is in the personal space (otherwise 404).                                                                                                  |
| AI gateway routes                          | `requireDeviceOrJob` makes a job token act as the owner (`user.id = claims.userId`, `deviceId = runnerId`), so AI use is metered to the owner like any of their requests. |

### The owner's routes

Session and `X-Cilica-Device`. A browser whose plan opens only what's shared with it (`shared` web editor scope) is refused all of them with 403 `web_editor_shared_only` (`requirePersonal`), since tasks read the personal space. The full request and response shapes are in `../client/docs/sync/server-api.md` (Remote tasks).

| Route                                               | What                                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/tasks/runner`                          | `{ runner: { id, keyId, encPk, signPk } \| null }`, null unless offered and the plan includes server runs.                                                                                                                                                                   |
| `GET /api/v1/tasks/remote`                          | `{ tasks, runs }`: the account's tasks (`RemoteTaskView`: `status` is `active`, `needs_key` or `paused`, plus `reason`, `activeRun`, `keyEpoch`, `nextRunAt`, `lastRunAt`) and up to 100 finished runs not collected yet, each with its envelope. `cache-control: no-store`. |
| `PUT` / `PATCH` / `DELETE /api/v1/tasks/remote/:id` | Hand over, reschedule, destroy.                                                                                                                                                                                                                                              |
| `POST /api/v1/tasks/remote/:id/run`                 | Run now.                                                                                                                                                                                                                                                                     |
| `POST /api/v1/tasks/remote/runs/:id/ack`            | A device collected the outcome. The server sets `deliveredAt` and drops the envelope.                                                                                                                                                                                        |

`toView` works out the status live: a stored `reason` wins, otherwise `runner_key_changed` if the task's runner key isn't the active one, or `space_key_rotated` if its epoch is behind.

### Admin surfaces

Management operations in `src/manage/operations/tasks.ts`: `GET /remote-tasks` (overview: settings, counts, last 24 h outcomes, runner key, nodes and health; scope `jobs:read`), `GET /remote-tasks/runs` (metadata only, scope `jobs:read`), `GET /accounts/:id/remote-tasks` (scope `accounts:read`), `DELETE /remote-tasks/:id` (destroys the key, audited `remote_tasks.task.delete`, scope `jobs:write`), and `POST /remote-tasks/runner-key/rotate`. None of these ever returns a key, a scope tag's meaning, a prompt or a result.

### Data

`src/db/schema/tasks.ts`:

- `runner_key`: `id` (the runner id results are signed as), `keyId` (unique, 16 hex), `encPk`, `signPk`, `sealedSecret`, `createdAt`, `retiredAt` (null = active).
- `remote_task`: `id` (the task's id in the owner's app), `userId`, `runnerKeyId`, `sealedKey` (the HPKE task key sealed again with `SecretBox`), `keyEpoch`, `scopeTag`, `schedule` (jsonb `RemoteSchedule`), `timeZone`, `model`, `nextRunAt` (jitter included, indexed), `lastScheduledAt`, `reason` (`space_key_rotated`, `runner_key_changed`, `refused`, `plan_lapsed`, or null), `createdAt`, `updatedAt`. Deleting the row destroys the key.
- `remote_task_run`: `id`, `taskId` (no foreign key, so runs outlive their task for the dashboard), `userId`, `status` (`queued`, `running`, `succeeded`, `failed`), `scheduledFor`, `startedAt`, `finishedAt`, `errorCode`, `attempts`, `envelope` (until collected), `deliveredAt`, `createdAt`.
- `runner_node`: `id` (`hostname:pid`), `version`, `problem`, `running`, `seenAt`.

**Retention** (`cleanup()`): an uncollected result is dropped 30 days after the run finished (`RESULT_TTL_MS`; the run is marked delivered with no envelope); run rows are deleted 90 days after creation (`RUN_HISTORY_MS`); `runner_node` rows unseen for a day are deleted.

### Security and privacy

- The server never opens the inner seal on a task key. Only a runner process, given the runner secret on stdin for one job, can. At rest the task key and the runner secret are each sealed with `SecretBox`, bound to their ids.
- The runner process gets an empty environment and no secrets in its arguments. What it read leaves with it when it exits.
- A job token reaches only the owner's personal space, only while the run is `running`, and only with the matching runner id in `X-Cilica-Device`.
- `errorCode` and runner `code` values are short machine codes. Never store or log runner output beyond them, and never log the job input (it holds the token, runner secret and task key).
- Runs, tasks and the dashboard show metadata only.

### Settings, env vars and entitlements

| Name                                                              | Default                          | Effect                                                                 |
| ----------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------- |
| `remoteTasks.enabled` (env `CILICA_REMOTE_TASKS`)                 | `true`                           | Whether the server offers remote tasks at all.                         |
| `remoteTasks.concurrency` (env `CILICA_REMOTE_TASKS_CONCURRENCY`) | 2 (1–64)                         | Runs each tasks node does at once.                                     |
| `remoteTasks.maxRunMinutes` (no env var)                          | 10 (1–60)                        | Run timeout. The job token lives one minute longer.                    |
| `CILICA_TASK_RUNNER`                                              | binary next to the server        | Path to `cilica-task-runner`.                                          |
| `CILICA_RUNNER_API_URL`                                           | `http://127.0.0.1:<CILICA_PORT>` | Where runner processes call this server's API (`Config.runnerApiUrl`). |
| `CILICA_ROLES`                                                    | `all`                            | The `tasks` role runs `TaskRunnerWorker`.                              |

Settings are defined in `src/settings/catalog.ts` and read from the environment first, then the database. Entitlements: features `remoteTasks` **and** `ai`, quota `remoteTasks` (number of tasks), and the AI quota for the runs' AI use.

### Tests

`test/remote-tasks.test.ts` uses a fake runner script written to a temp folder that answers what `mode.json` says. It covers offering, sealed task keys and destroying them, refusals for wrong runner key, old epoch and someone else's task, the task quota, single start across dispatchers, waiting on a space key change, a full run with result collection, refusals destroying keys, retries then failure, a failed run's code, a server error on the last try, retry after shutdown, job-token scope, AI metered to the owner, administration and rotation (audited), turning the feature off, plan lapse pausing and resuming, quietly dropping a run queued before a lapse, and Run now. `test/remote-schedule.test.ts` covers schedules, daylight saving, jitter and time zones. `test/queue.test.ts` covers the job queue underneath.

### Making changes

- **A tasks-only node** (`CILICA_ROLES=tasks`) has no HTTP listener, so the loopback default for `CILICA_RUNNER_API_URL` won't answer. `Config.load` refuses to start such a node without it; set it to an internal address of an `api` node.
- **Change the job format** (stdin or stdout) together with `crates/runner` in the app repo, and bump `RUNNER_PROTOCOL` if old runners can't read it. `health()` then reports the mismatch on the dashboard and remote tasks stop being offered until a matching runner is installed.
- **Add a refusal code.** Decide whether it destroys the key (add it to `DESTROYS_KEY`), marks the task as needing a new key (like `key_outdated`), or just fails the run. Keep it in step with the runner crate.
- **Add a schedule type.** Change `RemoteSchedule`, `scheduleSchema` and `RemoteScheduler.next` together, in step with `crates/scheduler/src/schedule.rs`. The app and server must agree on every time, or a task could run twice or never.
- **Never add a column or log field that holds task content, a prompt, the scope's meaning or the result in the clear.** Results are envelopes only.
- The dispatcher's raw SQL in `dispatch()` and `runNow()` must keep the task-row lock and the busy check. They are what make "one run at a time" hold across nodes.

## Webhooks

### Purpose

Outgoing webhooks tell outside services (billing, CRMs) about account and usage events (plan §14). They are configured from the dashboard or the management API. Payloads carry ids and metadata, never content.

### Events

`EVENTS` in `src/webhooks/webhooks.ts`: `account.created`, `account.verified`, `account.suspended`, `account.restored`, `account.deleted`, `organization.member_added`, `organization.member_removed`, `entitlement.changed`, `entitlement.expiring`, `usage.threshold_reached`, `usage.period_closed`, `share.created`, `share.deleted`, `link.created`, `link.disabled`, `link.revoked`, `remote_task.run_failed`. `account.created` is sent for every new account, however it was made (signing up, first-run setup, the dashboard or the API), from Better Auth's after-create hook (`onAccountCreated`, wired in `Services.create`), after the commit; if it can't be queued, that's logged and the sign-up still succeeds. `account.verified`, `entitlement.expiring` and `usage.period_closed` are declared but not emitted anywhere in `src/` yet.

### How it works

- **Endpoints** (`create`): the URL is checked with `assertDeliverable`. A signing secret `whsec_<24 random bytes in standard base64>` is generated (standard base64 because that's what Standard Webhooks libraries decode), sealed with `SecretBox` under `webhook:<id>`, and returned **once**. `rotateSecret` returns a new one the same way. `list` never returns secrets. `update` can change the URL (re-checked), events, description, and `enabled` (sets `disabledAt`).
- **`emit(type, data)`** finds enabled endpoints subscribed to `type`, writes one `webhook_delivery` per endpoint sharing one event id (so receivers can de-duplicate), and queues a `webhooks.deliver` job per delivery (`maxAttempts` 12, fairness key = endpoint id). Payload: `{ id, type, createdAt, data }`.
- **Delivery** (`deliver`, registered by `registerWorker()` on `worker` nodes, concurrency 16): it skips deliveries already succeeded or on disabled endpoints, re-checks the address, and POSTs the JSON with `redirect: "manual"` and a 10 s timeout. It signs in the Standard Webhooks format: `webhook-id` = event id, `webhook-timestamp` = Unix seconds, `webhook-signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`, with the key being the base64-decoded part of the secret after `whsec_`. Secrets made before 2026-12 are base64url; the server's decoder accepts both alphabets, so they still sign correctly, but receivers' libraries can't decode them until the secret is rotated. Any 2xx is success. Each attempt records `attempts`, `lastStatus`, `lastError` and `status`. A failure throws so the queue retries with exponential backoff and jitter (`min(1 h, 2^attempt s) × 0.5–1`). After the 12th attempt the delivery is `failed` and a warning is logged with ids only.
- **Replay** (`replay`) sets a delivery back to `pending`, queues it again and audits it, in one transaction (the job is inserted with the transaction, not through `queue.enqueue`).

### SSRF protection

`assertDeliverable` requires `https:` and refuses hosts that don't resolve or resolve to any private address (`reachOf`). It runs when an endpoint is saved and again before every delivery, and the delivery goes through the `PinnedHost` it returns, to the IP it checked. Redirects are never followed. `CILICA_WEBHOOKS_ALLOW_PRIVATE=true` (default `false`) allows private addresses, for self-hosters whose receivers are on their own network, and plain `http:` only to those private addresses; a public receiver still needs `https`.

### Data

`src/db/schema/manage.ts`: `webhook_endpoint` (`id`, `url`, `events` text array, `description`, `secret` sealed, `createdAt`, `disabledAt`) and `webhook_delivery` (`id`, `endpointId` cascade, `eventId`, `eventType`, `payload` jsonb, `status` `pending`/`succeeded`/`failed`, `attempts`, `lastStatus`, `lastError`, `createdAt`, `deliveredAt`).

### Surfaces

Management operations in `src/manage/operations/integrations.ts`, scope `webhooks:manage`: `GET/POST /webhooks`, `PATCH/DELETE /webhooks/:id`, `POST /webhooks/:id/rotate-secret`, `GET /webhooks/:id/deliveries`, `POST /webhook-deliveries/:id/replay`. Changes are audited (`webhook.create`, `webhook.update`, `webhook.rotate_secret`, `webhook.delete`, `webhook.replay`).

### Security and privacy

- Payloads hold ids and metadata only. Never emit an event whose `data` includes content, names of notes, prompts, emails beyond what the receiver already manages, or keys.
- The secret is shown only when it is created or rotated, and opened only to sign.
- `lastError` holds a short message written by the server, never the receiver's response body.

### Tests

`test/manage.test.ts` ("deliveries are signed in the Standard Webhooks format"). `usage.threshold_reached` and `remote_task.run_failed` are exercised through the metering and remote-task tests.

### Making changes

- **Add an event.** Add it to `EVENTS`, call `webhooks.emit` where it happens with ids and metadata only, and document it for receivers. The management API's event list validates against `EVENTS`.
- `emit` is called inside request paths, so keep it cheap. It only writes rows and queues jobs; delivery happens on `worker` nodes.
- Don't follow redirects or relax `assertDeliverable` beyond the existing env switch.
