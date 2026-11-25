import { eq } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { SecretBox } from "../crypto/secret-box.ts";
import type { Database } from "../db/database.ts";
import { serverSetting } from "../db/schema/index.ts";
import { SETTINGS, type SettingKey, type SettingValue } from "./catalog.ts";

/** How long a node trusts its cached copy before reading the database again. */
const CACHE_MS = 5_000;

/** How a setting looks to the dashboard and the management API. Secret values never appear. */
export interface SettingView {
  key: SettingKey;
  description: string;
  secret: boolean;
  /** The current value, or for secrets whether one is set. */
  value: unknown;
  /** Set when an environment variable fixes the value; it can't be changed here. */
  lockedBy?: string;
}

/** Raised when a setting can't be changed. The message is written for the admin. */
export class SettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingError";
  }
}

/**
 * Runtime settings, read from the environment first and the database second (plan §13).
 *
 * Values are cached per node for a few seconds, so a change made on one node reaches the others
 * within `CACHE_MS` without a message bus. Secret settings are sealed with the `SecretBox`, bound
 * to their key, and only ever opened inside the server.
 */
export class Settings {
  private cache = new Map<SettingKey, { value: unknown; at: number }>();

  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly audit: AuditLog,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  /** The current value of a setting, falling back to its default. */
  async get<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
    // Environment always wins
    const fromEnv = this.fromEnv(key);
    if (fromEnv !== undefined) return fromEnv as SettingValue<K>;

    // Then a fresh cached copy
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS)
      return cached.value as SettingValue<K>;

    // Then the database, then the default
    const value = (await this.fromDatabase(key)) ?? SETTINGS[key].default;
    this.cache.set(key, { value, at: Date.now() });
    return value as SettingValue<K>;
  }

  /** Changes a setting and records it in the audit log. Throws `SettingError` for bad input. */
  async set<K extends SettingKey>(
    key: K,
    value: unknown,
    actor: Actor,
  ): Promise<void> {
    const definition = SETTINGS[key];

    // Refuse changes to environment-locked settings
    if (definition.env && this.env[definition.env] !== undefined) {
      throw new SettingError(
        `This setting is fixed by the ${definition.env} environment variable. Change it there.`,
      );
    }

    // Validate against the setting's schema
    const parsed = definition.schema.safeParse(value);
    if (!parsed.success) {
      throw new SettingError(
        `That value isn't valid: ${parsed.error.issues[0]?.message ?? "check the format"}.`,
      );
    }

    // Seal secrets, store plain values as JSON
    const row = definition.secret
      ? {
          key,
          value: null,
          sealed: await this.box.seal(
            JSON.stringify(parsed.data),
            `setting:${key}`,
          ),
        }
      : { key, value: parsed.data as object, sealed: null };

    // Write and audit together
    const before = definition.secret
      ? undefined
      : { value: await this.get(key) };
    await this.db.primary.transaction(async (tx) => {
      await tx
        .insert(serverSetting)
        .values({ ...row, updatedBy: actor.id, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: serverSetting.key,
          set: {
            value: row.value,
            sealed: row.sealed,
            updatedBy: actor.id,
            updatedAt: new Date(),
          },
        });
      await this.audit.record(
        actor,
        {
          action: "setting.update",
          targetType: "setting",
          targetId: key,
          before,
          after: definition.secret
            ? { secret: "replaced" }
            : { value: parsed.data },
        },
        tx,
      );
    });
    this.cache.delete(key);
  }

  /** Every setting as the dashboard shows it, with secrets reduced to whether they're set. */
  async list(): Promise<SettingView[]> {
    const views: SettingView[] = [];
    for (const key of Object.keys(SETTINGS) as SettingKey[]) {
      const definition: (typeof SETTINGS)[SettingKey] = SETTINGS[key];
      const value = await this.get(key);
      views.push({
        key,
        description: definition.description,
        secret: definition.secret === true,
        value:
          "secret" in definition && definition.secret ? value !== "" : value,
        lockedBy:
          definition.env && this.env[definition.env] !== undefined
            ? definition.env
            : undefined,
      });
    }
    return views;
  }

  /** Re-seals every secret setting under the current master key, after a key rotation. */
  async resealAll(): Promise<number> {
    const rows = await this.db.primary.select().from(serverSetting);
    let count = 0;
    for (const row of rows) {
      if (!row.sealed || !this.box.needsReseal(row.sealed)) continue;
      const context = `setting:${row.key}`;
      const sealed = await this.box.seal(
        await this.box.open(row.sealed, context),
        context,
      );
      await this.db.primary
        .update(serverSetting)
        .set({ sealed })
        .where(eq(serverSetting.key, row.key));
      count++;
    }
    return count;
  }

  // ---------- Sources ---------- //

  /** Reads and validates a value from the environment, or `undefined` when it isn't set there. */
  private fromEnv(key: SettingKey): unknown {
    const definition = SETTINGS[key];
    const raw = definition.env ? this.env[definition.env] : undefined;
    if (raw === undefined) return undefined;

    // Strings are taken as-is; lists accept comma-separated values; other types are JSON
    const defaultValue: unknown = definition.default;
    const candidate =
      typeof defaultValue === "string"
        ? raw
        : Array.isArray(defaultValue)
          ? raw
              .split(",")
              .map((part) => part.trim())
              .filter(Boolean)
          : JSON.parse(raw);
    const parsed = definition.schema.safeParse(candidate);
    if (!parsed.success)
      throw new SettingError(
        `${definition.env} isn't valid: ${parsed.error.issues[0]?.message}.`,
      );
    return parsed.data;
  }

  /** Reads a stored value, opening it if it's a secret. Invalid stored values fall back to the default. */
  private async fromDatabase(key: SettingKey): Promise<unknown> {
    const [row] = await this.db.primary
      .select()
      .from(serverSetting)
      .where(eq(serverSetting.key, key));
    if (!row) return undefined;

    // Open sealed secrets
    const raw = row.sealed
      ? JSON.parse(await this.box.open(row.sealed, `setting:${key}`))
      : row.value;
    const parsed = SETTINGS[key].schema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }
}
