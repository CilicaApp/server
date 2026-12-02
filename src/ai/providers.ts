import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { SecretBox } from "../crypto/secret-box.ts";
import type { FeatureDescriptor } from "../capabilities/capabilities.ts";
import type { Database } from "../db/database.ts";
import {
  AI_PROVIDER_KINDS,
  type AiProviderKind,
  aiModel,
  aiProvider,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { PinnedHost } from "../net/pinned-host.ts";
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

// ---------- Kinds ---------- //

/** The client API a model is reached through. */
export type AiProtocol = "anthropic" | "openai";

/** Which client API each kind of provider speaks. Ollama has an OpenAI-compatible endpoint. */
export const PROTOCOL_OF: Record<AiProviderKind, AiProtocol> = {
  anthropic: "anthropic",
  openai_compat: "openai",
  ollama: "openai",
};

/** Standard addresses, used when the admin leaves the address empty. */
const DEFAULT_BASE_URL: Partial<Record<AiProviderKind, string>> = {
  anthropic: "https://api.anthropic.com",
  ollama: "http://localhost:11434/v1",
};

/** Kinds that can't work without a key. */
const NEEDS_KEY: ReadonlySet<AiProviderKind> = new Set(["anthropic"]);

/** The Anthropic API version the gateway sends when the client doesn't name one. */
export const ANTHROPIC_VERSION = "2026-10-21";

/** How long a node trusts its cached copy of the providers and models. */
const CACHE_MS = 5_000;

// ---------- Inputs ---------- //

/** A provider as created. */
export const aiProviderInputSchema = z.object({
  kind: z.enum(AI_PROVIDER_KINDS),
  name: z.string().trim().min(1).max(60),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().min(1).max(1000).optional(),
  enabled: z.boolean().default(true),
});

/** A provider as edited. The key is changed on its own. */
export const aiProviderUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    baseUrl: z.string().trim().min(1).max(500),
    enabled: z.boolean(),
  })
  .partial();

/** A model as created. */
export const aiModelInputSchema = z.object({
  id: z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/,
      "use letters, numbers, dots, colons, slashes and hyphens",
    ),
  providerId: z.uuid(),
  upstreamModel: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(80),
  inputCreditsPerMTok: z.number().int().nonnegative().default(0),
  outputCreditsPerMTok: z.number().int().nonnegative().default(0),
  contextWindow: z.number().int().positive().nullable().default(null),
  enabled: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
});

/** A model as edited. Its public id and provider stay. */
export const aiModelUpdateSchema = aiModelInputSchema
  .omit({ id: true, providerId: true })
  .partial();

// ---------- Views ---------- //

type ProviderRow = typeof aiProvider.$inferSelect;
type ModelRow = typeof aiModel.$inferSelect;

/** A provider as admins see it. The key never appears, only whether it's set. */
export type AiProviderView = Omit<ProviderRow, "apiKey"> & KeyView;

/** A model as clients see it. */
export interface PublicModel {
  id: string;
  displayName: string;
  protocol: AiProtocol;
  contextWindow: number | null;
}

/** Everything the gateway needs to relay one request. Holds the opened key; never log it. */
export interface ResolvedModel {
  model: ModelRow;
  provider: Omit<ProviderRow, "apiKey">;
  protocol: AiProtocol;
  apiKey: string | null;
}

/** Enabled providers and models, as cached per node. */
interface Snapshot {
  providers: Map<string, ProviderRow>;
  models: ModelRow[];
  at: number;
}

// ---------- AiProviders ---------- //

/**
 * The AI gateway's upstream providers and the models offered through them (plan §11, §13),
 * managed from the dashboard and the management API. Every change is audited in the same
 * transaction. Keys are sealed at rest and only opened when a request goes upstream.
 *
 * The gateway reads through a per-node cache, so a change reaches every node within `CACHE_MS`.
 */
export class AiProviders {
  private readonly keys: ProviderKeys;
  private snapshot: Snapshot | undefined;

  constructor(
    private readonly db: Database,
    box: SecretBox,
    private readonly audit: AuditLog,
    private readonly upstream: UpstreamPolicy,
  ) {
    this.keys = new ProviderKeys(box, "ai-provider");
  }

  // ---------- Providers ---------- //

  /** Every provider and model, for the dashboard. */
  async list(): Promise<{
    providers: AiProviderView[];
    models: Array<ModelRow & { protocol: AiProtocol }>;
  }> {
    const providers = await this.db.primary
      .select()
      .from(aiProvider)
      .orderBy(asc(aiProvider.createdAt));
    const models = await this.db.primary
      .select()
      .from(aiModel)
      .orderBy(asc(aiModel.sortOrder), asc(aiModel.id));
    const kinds = new Map(providers.map((row) => [row.id, row.kind]));
    return {
      providers: await Promise.all(providers.map((row) => this.view(row))),
      models: models.map((row) => ({
        ...row,
        protocol: PROTOCOL_OF[kinds.get(row.providerId)!],
      })),
    };
  }

  /** Adds a provider, sealing its key. */
  async createProvider(
    input: z.output<typeof aiProviderInputSchema>,
    actor: Actor,
  ): Promise<AiProviderView> {
    // Fill in the standard address and check it
    const baseUrl = input.baseUrl || DEFAULT_BASE_URL[input.kind];
    if (!baseUrl)
      throw HttpError.badRequest(
        "Add the service's address, the one that ends in /v1.",
        "invalid_provider",
      );
    const checked = await this.checkAddress(baseUrl);
    if (NEEDS_KEY.has(input.kind) && !input.apiKey)
      throw HttpError.badRequest(
        "Add the provider's API key.",
        "invalid_provider",
      );

    // Insert, seal the key against the new id, and audit together
    const id = Bun.randomUUIDv7();
    const row = await this.db.primary.transaction(async (tx) => {
      const [created] = await tx
        .insert(aiProvider)
        .values({
          id,
          kind: input.kind,
          name: input.name,
          baseUrl: checked,
          apiKey: input.apiKey ? await this.keys.seal(id, input.apiKey) : null,
          enabled: input.enabled,
        })
        .returning();
      await this.audit.record(
        actor,
        {
          action: "ai_provider.create",
          targetType: "ai_provider",
          targetId: id,
          after: {
            kind: input.kind,
            name: input.name,
            baseUrl: checked,
            enabled: input.enabled,
          },
        },
        tx,
      );
      return created!;
    });
    this.invalidate();
    return this.view(row);
  }

  /** Changes a provider's name, address or whether it's on. */
  async updateProvider(
    id: string,
    input: z.output<typeof aiProviderUpdateSchema>,
    actor: Actor,
  ): Promise<void> {
    const baseUrl = input.baseUrl
      ? await this.checkAddress(input.baseUrl)
      : undefined;
    await this.db.primary.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(aiProvider)
        .where(eq(aiProvider.id, id))
        .for("update");
      if (!before) throw notFound();
      await tx
        .update(aiProvider)
        .set({ name: input.name, baseUrl, enabled: input.enabled })
        .where(eq(aiProvider.id, id));
      await this.audit.record(
        actor,
        {
          action: "ai_provider.update",
          targetType: "ai_provider",
          targetId: id,
          before: {
            name: before.name,
            baseUrl: before.baseUrl,
            enabled: before.enabled,
          },
          after: { ...input, baseUrl },
        },
        tx,
      );
    });
    this.invalidate();
  }

  /** Replaces or removes a provider's key. The key itself never reaches the audit log. */
  async setProviderKey(
    id: string,
    apiKey: string | null,
    actor: Actor,
  ): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .update(aiProvider)
        .set({ apiKey: apiKey ? await this.keys.seal(id, apiKey) : null })
        .where(eq(aiProvider.id, id))
        .returning({ id: aiProvider.id });
      if (!row) throw notFound();
      await this.audit.record(
        actor,
        {
          action: apiKey ? "ai_provider.set_key" : "ai_provider.remove_key",
          targetType: "ai_provider",
          targetId: id,
        },
        tx,
      );
    });
    this.invalidate();
  }

  /** Removes a provider and the models offered through it. */
  async deleteProvider(id: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .delete(aiProvider)
        .where(eq(aiProvider.id, id))
        .returning({ name: aiProvider.name, kind: aiProvider.kind });
      if (!row) throw notFound();
      await this.audit.record(
        actor,
        {
          action: "ai_provider.delete",
          targetType: "ai_provider",
          targetId: id,
          before: row,
        },
        tx,
      );
    });
    this.invalidate();
  }

  /** Checks the provider's address and key by listing its models. */
  async testProvider(id: string): Promise<ConnectionTest> {
    const [row] = await this.db.primary
      .select()
      .from(aiProvider)
      .where(eq(aiProvider.id, id));
    if (!row) throw notFound();
    const key = await this.keys.open(row.id, row.apiKey);
    let host: PinnedHost;
    try {
      host = await this.upstream.check(row.baseUrl, "http");
    } catch (error) {
      if (error instanceof UpstreamAddressError)
        return { ok: false, message: error.message };
      throw error;
    }
    return PROTOCOL_OF[row.kind] === "anthropic"
      ? testWithGet(
          host,
          `${row.baseUrl}/v1/models?limit=1`,
          {
            "x-api-key": key ?? "",
            "anthropic-version": ANTHROPIC_VERSION,
          },
          row.name,
        )
      : testWithGet(
          host,
          `${row.baseUrl}/models`,
          key ? { authorization: `Bearer ${key}` } : {},
          row.name,
        );
  }

  // ---------- Models ---------- //

  /** Offers a model through a provider. */
  async createModel(
    input: z.output<typeof aiModelInputSchema>,
    actor: Actor,
  ): Promise<ModelRow> {
    const row = await this.db.primary.transaction(async (tx) => {
      const [provider] = await tx
        .select({ id: aiProvider.id })
        .from(aiProvider)
        .where(eq(aiProvider.id, input.providerId));
      if (!provider) throw notFound();
      const [created] = await tx
        .insert(aiModel)
        .values(input)
        .onConflictDoNothing()
        .returning();
      if (!created)
        throw HttpError.conflict(
          "A model with that id already exists. Pick another id.",
          "model_exists",
        );
      await this.audit.record(
        actor,
        {
          action: "ai_model.create",
          targetType: "ai_model",
          targetId: input.id,
          after: input,
        },
        tx,
      );
      return created;
    });
    this.invalidate();
    return row;
  }

  /** Changes a model's upstream name, display name, pricing, order or whether it's on. */
  async updateModel(
    id: string,
    input: z.output<typeof aiModelUpdateSchema>,
    actor: Actor,
  ): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(aiModel)
        .where(eq(aiModel.id, id))
        .for("update");
      if (!before) throw HttpError.notFound("There's no model with that id.");
      await tx.update(aiModel).set(input).where(eq(aiModel.id, id));
      await this.audit.record(
        actor,
        {
          action: "ai_model.update",
          targetType: "ai_model",
          targetId: id,
          before,
          after: input,
        },
        tx,
      );
    });
    this.invalidate();
  }

  /** Stops offering a model. Past usage keeps its id. */
  async deleteModel(id: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .delete(aiModel)
        .where(eq(aiModel.id, id))
        .returning();
      if (!row) throw HttpError.notFound("There's no model with that id.");
      await this.audit.record(
        actor,
        {
          action: "ai_model.delete",
          targetType: "ai_model",
          targetId: id,
          before: row,
        },
        tx,
      );
    });
    this.invalidate();
  }

  // ---------- Gateway lookups ---------- //

  /** Models people can use now: enabled, on an enabled provider that has what it needs. */
  async publicModels(protocol?: AiProtocol): Promise<PublicModel[]> {
    const { providers, models } = await this.current();
    return models
      .map((model) => ({
        model,
        protocol: PROTOCOL_OF[providers.get(model.providerId)!.kind],
      }))
      .filter((entry) => !protocol || entry.protocol === protocol)
      .map(({ model, protocol }) => ({
        id: model.id,
        displayName: model.displayName,
        protocol,
        contextWindow: model.contextWindow,
      }));
  }

  /** The `ai` entry in the capabilities document: the models on offer, or nothing when none are. */
  async feature(): Promise<FeatureDescriptor | null> {
    const models = await this.publicModels();
    if (models.length === 0) return null;
    return {
      details: {
        models: models.map(({ id, displayName, protocol }) => ({
          id,
          displayName,
          protocol,
        })),
      },
    };
  }

  /** Finds a usable model by its public id, with its provider and opened key. */
  async resolve(publicId: string): Promise<ResolvedModel | null> {
    const { providers, models } = await this.current();
    const model = models.find((row) => row.id === publicId);
    if (!model) return null;
    const { apiKey, ...provider } = providers.get(model.providerId)!;
    return {
      model,
      provider,
      protocol: PROTOCOL_OF[provider.kind],
      apiKey: await this.keys.open(provider.id, apiKey),
    };
  }

  // ---------- Helpers ---------- //

  /** The cached usable providers and models, reloaded when stale. */
  private async current(): Promise<Snapshot> {
    if (this.snapshot && Date.now() - this.snapshot.at < CACHE_MS)
      return this.snapshot;

    // Providers that are on and have the key they need, then their enabled models
    const providers = (
      await this.db.reader
        .select()
        .from(aiProvider)
        .where(eq(aiProvider.enabled, true))
    ).filter((row) => row.apiKey || !NEEDS_KEY.has(row.kind));
    const usable = new Map(providers.map((row) => [row.id, row]));
    const models = (
      await this.db.reader
        .select()
        .from(aiModel)
        .where(eq(aiModel.enabled, true))
        .orderBy(asc(aiModel.sortOrder), asc(aiModel.id))
    ).filter((row) => usable.has(row.providerId));
    this.snapshot = { providers: usable, models, at: Date.now() };
    return this.snapshot;
  }

  /** Drops this node's cache after a change made here. */
  private invalidate(): void {
    this.snapshot = undefined;
  }

  /** An admin's view of a provider. */
  private async view(row: ProviderRow): Promise<AiProviderView> {
    const { apiKey, ...rest } = row;
    return { ...rest, ...(await this.keys.view(row.id, apiKey)) };
  }

  /** Checks an address for the dashboard, turning a refusal into a 400. */
  private async checkAddress(address: string): Promise<string> {
    try {
      const { url } = await this.upstream.check(address, "http");
      return url.href.replace(/\/+$/, "");
    } catch (error) {
      if (error instanceof UpstreamAddressError)
        throw HttpError.badRequest(error.message, "invalid_provider");
      throw error;
    }
  }
}

/** The usual not-found for providers. */
function notFound(): HttpError {
  return HttpError.notFound("There's no AI provider with that id.");
}
