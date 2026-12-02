import { asc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { SecretBox } from "../crypto/secret-box.ts";
import type { PinnedHost } from "../net/pinned-host.ts";
import type { FeatureDescriptor } from "../capabilities/capabilities.ts";
import type { Database } from "../db/database.ts";
import {
  TRANSCRIPTION_PROVIDER_KINDS,
  type TranscriptionProviderKind,
  transcriptionProvider,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import {
  type ConnectionTest,
  type KeyView,
  ProviderKeys,
  testWithGet,
} from "../providers/provider-keys.ts";
import {
  UpstreamAddressError,
  type UpstreamPolicy,
} from "../providers/upstream.ts";
import {
  OPENAI_BASE_URL,
  OPENAI_DEFAULT_MODEL,
  STREAM_DIALECTS,
  type TranscriptionTransport,
  hasLiveSpeakers,
  transportOf,
} from "./dialects.ts";

/** How long a node trusts its cached copy of the active provider. */
const CACHE_MS = 5_000;

/** How long a connection test waits for a streaming provider to answer. */
const PROBE_MS = 10_000;

// ---------- Inputs ---------- //

/** A provider as created. */
export const transcriptionProviderInputSchema = z.object({
  kind: z.enum(TRANSCRIPTION_PROVIDER_KINDS),
  name: z.string().trim().min(1).max(60),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().min(1).max(1000).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().optional(),
  creditsPerHour: z.number().int().nonnegative().nullable().default(null),
  maxConcurrent: z.number().int().positive().nullable().default(null),
});

/** A provider as edited. The key is changed on its own. */
export const transcriptionProviderUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    baseUrl: z.string().trim().max(500).nullable(),
    model: z.string().trim().min(1).max(200).nullable(),
    enabled: z.boolean(),
    isDefault: z.boolean(),
    creditsPerHour: z.number().int().nonnegative().nullable(),
    maxConcurrent: z.number().int().positive().nullable(),
  })
  .partial();

// ---------- Views ---------- //

type ProviderRow = typeof transcriptionProvider.$inferSelect;

/** A provider as admins see it. The key never appears, only whether it's set. */
export type TranscriptionProviderView = Omit<ProviderRow, "apiKey"> &
  KeyView & { transport: TranscriptionTransport };

/** The provider audio goes to, with its opened key. Never log it. */
export interface ActiveProvider {
  provider: Omit<ProviderRow, "apiKey">;
  transport: TranscriptionTransport;
  /** The address to call: the admin's, or the service's standard one. */
  baseUrl: string;
  /** The model to use, when the admin fixed one (always set for file providers). */
  model: string | null;
  apiKey: string | null;
}

// ---------- TranscriptionProviders ---------- //

/**
 * Cloud transcription providers for the relay (plan §11, §13), managed from the dashboard and the
 * management API. One enabled provider is the default, and that's where people's audio goes;
 * the app names it in its consent text. Changes are audited in the same transaction; keys are
 * sealed and only opened when a stream or file goes upstream.
 */
export class TranscriptionProviders {
  private readonly keys: ProviderKeys;
  private cached: { row: ProviderRow | null; at: number } | undefined;

  constructor(
    private readonly db: Database,
    box: SecretBox,
    private readonly audit: AuditLog,
    private readonly upstream: UpstreamPolicy,
  ) {
    this.keys = new ProviderKeys(box, "transcription-provider");
  }

  // ---------- Admin ---------- //

  /** Every provider, for the dashboard. */
  async list(): Promise<TranscriptionProviderView[]> {
    const rows = await this.db.primary
      .select()
      .from(transcriptionProvider)
      .orderBy(asc(transcriptionProvider.createdAt));
    return Promise.all(rows.map((row) => this.view(row)));
  }

  /** Adds a provider. The first one becomes the default. */
  async create(
    input: z.output<typeof transcriptionProviderInputSchema>,
    actor: Actor,
  ): Promise<TranscriptionProviderView> {
    // Check the address and the model the kind needs
    const baseUrl = input.baseUrl
      ? await this.checkAddress(input.kind, input.baseUrl)
      : null;
    assertComplete(input.kind, baseUrl, input.model ?? null);

    const id = Bun.randomUUIDv7();
    const row = await this.db.primary.transaction(async (tx) => {
      // The first provider is the default; asking for the default moves it here
      const [existing] = await tx
        .select({ id: transcriptionProvider.id })
        .from(transcriptionProvider)
        .limit(1);
      const isDefault = input.isDefault ?? !existing;
      if (isDefault)
        await tx
          .update(transcriptionProvider)
          .set({ isDefault: false })
          .where(eq(transcriptionProvider.isDefault, true));

      // Insert with the key sealed against the new id, and audit
      const [created] = await tx
        .insert(transcriptionProvider)
        .values({
          id,
          kind: input.kind,
          name: input.name,
          baseUrl,
          apiKey: input.apiKey ? await this.keys.seal(id, input.apiKey) : null,
          model: input.model ?? null,
          enabled: input.enabled,
          isDefault,
          creditsPerHour: input.creditsPerHour,
          maxConcurrent: input.maxConcurrent,
        })
        .returning();
      const { apiKey: _, ...after } = input;
      await this.audit.record(
        actor,
        {
          action: "transcription_provider.create",
          targetType: "transcription_provider",
          targetId: id,
          after: { ...after, baseUrl, isDefault },
        },
        tx,
      );
      return created!;
    });
    this.cached = undefined;
    return this.view(row);
  }

  /** Changes a provider's settings, or makes it the default. */
  async update(
    id: string,
    input: z.output<typeof transcriptionProviderUpdateSchema>,
    actor: Actor,
  ): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(transcriptionProvider)
        .where(eq(transcriptionProvider.id, id))
        .for("update");
      if (!before) throw notFound();

      // Check the merged settings still make a working provider
      const baseUrl =
        input.baseUrl === undefined
          ? before.baseUrl
          : input.baseUrl &&
            (await this.checkAddress(before.kind, input.baseUrl));
      const model = input.model === undefined ? before.model : input.model;
      assertComplete(before.kind, baseUrl || null, model);

      // Only one default
      if (input.isDefault)
        await tx
          .update(transcriptionProvider)
          .set({ isDefault: false })
          .where(ne(transcriptionProvider.id, id));
      await tx
        .update(transcriptionProvider)
        .set({ ...input, baseUrl: baseUrl || null })
        .where(eq(transcriptionProvider.id, id));
      const { apiKey: _, ...previous } = before;
      await this.audit.record(
        actor,
        {
          action: "transcription_provider.update",
          targetType: "transcription_provider",
          targetId: id,
          before: previous,
          after: input,
        },
        tx,
      );
    });
    this.cached = undefined;
  }

  /** Replaces or removes a provider's key. The key itself never reaches the audit log. */
  async setKey(id: string, apiKey: string | null, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .update(transcriptionProvider)
        .set({ apiKey: apiKey ? await this.keys.seal(id, apiKey) : null })
        .where(eq(transcriptionProvider.id, id))
        .returning({ id: transcriptionProvider.id });
      if (!row) throw notFound();
      await this.audit.record(
        actor,
        {
          action: apiKey
            ? "transcription_provider.set_key"
            : "transcription_provider.remove_key",
          targetType: "transcription_provider",
          targetId: id,
        },
        tx,
      );
    });
    this.cached = undefined;
  }

  /** Removes a provider. Streams already open keep going until they end. */
  async remove(id: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .delete(transcriptionProvider)
        .where(eq(transcriptionProvider.id, id))
        .returning({
          name: transcriptionProvider.name,
          kind: transcriptionProvider.kind,
        });
      if (!row) throw notFound();
      await this.audit.record(
        actor,
        {
          action: "transcription_provider.delete",
          targetType: "transcription_provider",
          targetId: id,
          before: row,
        },
        tx,
      );
    });
    this.cached = undefined;
  }

  /** Checks a provider's address and key: a stream opened and ended at once, or a model listing. */
  async test(id: string): Promise<ConnectionTest> {
    const [row] = await this.db.primary
      .select()
      .from(transcriptionProvider)
      .where(eq(transcriptionProvider.id, id));
    if (!row) throw notFound();
    const active = await this.activate(row);
    if (!active.apiKey && row.kind !== "openai_compat")
      return { ok: false, message: "Add the provider's API key first." };

    // The address must still be allowed
    let host: PinnedHost;
    try {
      host = await this.upstream.check(
        active.baseUrl,
        active.transport === "stream" ? "ws" : "http",
      );
    } catch (error) {
      if (error instanceof UpstreamAddressError)
        return { ok: false, message: error.message };
      throw error;
    }

    // File providers list their models; streaming ones open a stream and end it straight away
    if (active.transport === "file")
      return testWithGet(
        host,
        `${active.baseUrl}/models`,
        active.apiKey ? { authorization: `Bearer ${active.apiKey}` } : {},
        row.name,
      );
    return probeStream(row, host, active.apiKey!, active.model);
  }

  // ---------- Relay lookups ---------- //

  /** The default provider, if it's enabled and has what it needs. */
  async active(): Promise<ActiveProvider | null> {
    if (!this.cached || Date.now() - this.cached.at >= CACHE_MS) {
      const [row] = await this.db.reader
        .select()
        .from(transcriptionProvider)
        .where(eq(transcriptionProvider.isDefault, true));
      this.cached = { row: row ?? null, at: Date.now() };
    }
    const row = this.cached.row;
    if (!row?.enabled || (!row.apiKey && row.kind !== "openai_compat"))
      return null;
    return this.activate(row);
  }

  /**
   * The `transcription` entry in the capabilities document: who audio goes to (the app names the
   * provider in its consent text), how to reach it, and whether it labels speakers live.
   */
  async feature(): Promise<FeatureDescriptor | null> {
    const active = await this.active();
    if (!active) return null;
    return {
      details: {
        provider: active.provider.name,
        protocol: active.provider.kind,
        transport: active.transport,
        liveSpeakers: hasLiveSpeakers(active.provider.kind),
      },
    };
  }

  // ---------- Helpers ---------- //

  /** Fills in standard addresses and models and opens the key. */
  private async activate(row: ProviderRow): Promise<ActiveProvider> {
    const { apiKey, ...provider } = row;
    const transport = transportOf(row.kind);
    const fallback =
      STREAM_DIALECTS[row.kind]?.defaultUrl ??
      (row.kind === "openai" ? OPENAI_BASE_URL : "");
    return {
      provider,
      transport,
      baseUrl: row.baseUrl ?? fallback,
      model: row.model ?? (row.kind === "openai" ? OPENAI_DEFAULT_MODEL : null),
      apiKey: await this.keys.open(row.id, apiKey),
    };
  }

  /** An admin's view of a provider. */
  private async view(row: ProviderRow): Promise<TranscriptionProviderView> {
    const { apiKey, ...rest } = row;
    return {
      ...rest,
      ...(await this.keys.view(row.id, apiKey)),
      transport: transportOf(row.kind),
    };
  }

  /** Checks an address for the dashboard, turning a refusal into a 400. */
  private async checkAddress(
    kind: TranscriptionProviderKind,
    address: string,
  ): Promise<string> {
    try {
      const { url } = await this.upstream.check(
        address,
        transportOf(kind) === "stream" ? "ws" : "http",
      );
      return url.href.replace(/\/+$/, "");
    } catch (error) {
      if (error instanceof UpstreamAddressError)
        throw HttpError.badRequest(error.message, "invalid_provider");
      throw error;
    }
  }
}

// ---------- Module helpers ---------- //

/** The usual not-found for providers. */
function notFound(): HttpError {
  return HttpError.notFound("There's no transcription provider with that id.");
}

/** OpenAI-compatible services have no standard address or model, so both are required. */
function assertComplete(
  kind: TranscriptionProviderKind,
  baseUrl: string | null,
  model: string | null,
): void {
  if (kind !== "openai_compat") return;
  if (!baseUrl)
    throw HttpError.badRequest(
      "Add the service's address, the one that ends in /v1.",
      "invalid_provider",
    );
  if (!model)
    throw HttpError.badRequest(
      "Add the name of the model to transcribe with.",
      "invalid_provider",
    );
}

/**
 * Opens a stream to the provider with the key, configures it and ends it at once. A refused
 * handshake, an error message or an error close code means the key or address is wrong.
 */
async function probeStream(
  row: ProviderRow,
  host: PinnedHost,
  key: string,
  model: string | null,
): Promise<ConnectionTest> {
  const dialect = STREAM_DIALECTS[row.kind]!;
  const probe = dialect.probe(model);
  const url = new URL(host.url.href);
  url.search = probe.query;

  return new Promise<ConnectionTest>((resolve) => {
    const socket = host.webSocket(url.href, { headers: dialect.auth(key) });
    const done = (result: ConnectionTest) => {
      clearTimeout(timer);
      resolve(result);
      socket.close();
    };
    const timer = setTimeout(
      () => done({ ok: false, message: `${row.name} didn't answer in time.` }),
      PROBE_MS,
    );

    // Configure and end the stream as soon as it opens
    socket.addEventListener("open", () => {
      for (const message of probe.messages) socket.send(message);
    });

    // The first reply says whether the key works
    socket.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : "";
      const failed = /"error_code"|"type"\s*:\s*"Error"|"err_code"/.test(text);
      done(
        failed
          ? {
              ok: false,
              message: `${row.name} refused the key or the settings. Check them, then try again.`,
            }
          : { ok: true, message: `${row.name} accepted the address and key.` },
      );
    });

    // A closed stream is fine unless it was closed for a policy or server error
    socket.addEventListener("close", (event) =>
      done(
        event.code === 1000 || event.code === 1005
          ? { ok: true, message: `${row.name} accepted the address and key.` }
          : {
              ok: false,
              message: `${row.name} closed the connection (code ${event.code}). Check the key.`,
            },
      ),
    );
    socket.addEventListener("error", (event) => {
      const status = /status code: (\d{3})/.exec(
        String((event as ErrorEvent).message ?? ""),
      )?.[1];
      done({
        ok: false,
        message:
          status === "401" || status === "403"
            ? `${row.name} refused the key. Check it, then save it again.`
            : `${row.name} couldn't be reached. Check the address.`,
      });
    });
  });
}
