import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  isNotNull,
  notLike,
  or,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/database.ts";
import {
  aiProvider,
  apiKey,
  failedJob,
  job,
  remoteTask,
  runnerKey,
  serverSetting,
  transcriptionProvider,
  twoFactor,
  webhookEndpoint,
} from "../db/schema/index.ts";
import type { Logger } from "../logger.ts";
import type { SecretBox } from "./secret-box.ts";

/** Rows read and re-sealed at a time, so a large table never holds a long transaction. */
const BATCH = 200;

/** The queue the outbox puts sealed emails on, and the context it seals them with. */
const EMAIL_QUEUE = "email.send";
const EMAIL_CONTEXT = "job:email";

/** One sealed value found in a row. */
interface Found {
  /** The row's primary key, also the cursor for the next batch. */
  key: string;
  value: string;
  context: string;
}

/**
 * Where sealed values live: how to read a batch of them that aren't sealed with the current key,
 * and how to write one back only if it hasn't changed since it was read.
 */
interface Target {
  name: string;
  batch(after: string): Promise<Found[]>;
  write(found: Found, value: string): Promise<boolean>;
}

/** What a pass did. */
export interface ResealResult {
  /** Values now sealed with the current key. */
  resealed: number;
  /** Values that couldn't be opened with either key (logged by target, never by value). */
  failed: number;
}

// ---------- Reseal ---------- //

/**
 * Re-seals the server's own secrets under the current master key after a rotation, so
 * `CILICA_MASTER_KEY_PREVIOUS` can be removed. It covers every value the `SecretBox` seals
 * (secret settings, provider API keys, webhook and API key signing secrets, runner key secrets,
 * task keys at rest, queued and failed emails) and what Better Auth
 * encrypts with its master-key-derived secret (two-factor secrets and backup codes).
 *
 * Safe to run again and alongside normal traffic: each value is written back only if its row
 * still holds what was read, so a value changed meanwhile is left as the change made it.
 */
export class Reseal {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly auth: Auth,
    private readonly logger: Logger,
  ) {}

  /** Re-seals everything sealed with an older key, a batch at a time. */
  async run(): Promise<ResealResult> {
    const result: ResealResult = { resealed: 0, failed: 0 };
    for (const target of await this.targets()) {
      // Walk the target by key, so values that can't be opened are passed over, not retried
      let after = "";
      for (;;) {
        const rows = await target.batch(after);
        for (const found of rows) {
          after = found.key;
          const value = await this.reseal(target, found);
          if (value === null) {
            result.failed++;
            continue;
          }
          if (await target.write(found, value)) result.resealed++;
        }
        if (rows.length < BATCH) break;
      }
    }

    // Counts only: the values themselves never reach a log line
    if (result.resealed > 0 || result.failed > 0)
      this.logger.info("re-sealed secrets under the current master key", {
        count: result.resealed,
        failed: result.failed,
      });
    return result;
  }

  /** The value sealed again with the current key, or `null` when neither key opens it. */
  private async reseal(target: Target, found: Found): Promise<string | null> {
    try {
      return target.name.startsWith("auth:")
        ? await this.resealAuth(found.value)
        : await this.box.seal(
            await this.box.open(found.value, found.context),
            found.context,
          );
    } catch (error) {
      this.logger.warn("a sealed value couldn't be re-sealed", {
        target: target.name,
        rowKey: found.key,
        error,
      });
      return null;
    }
  }

  /** A Better Auth value encrypted again with its current secret. */
  private async resealAuth(value: string): Promise<string> {
    const key = (await this.auth.$context).secretConfig;
    return symmetricEncrypt({
      key,
      data: await symmetricDecrypt({ key, data: value }),
    });
  }

  // ---------- Targets ---------- //

  /** Every place sealed values live. */
  private async targets(): Promise<Target[]> {
    const prefix = this.box.currentPrefix;
    const context = await this.auth.$context;
    const config = context.secretConfig;
    const authPrefix =
      typeof config === "string" ? null : `$ba$${config.currentVersion}$`;

    const targets: Target[] = [
      this.column(
        "setting",
        serverSetting,
        serverSetting.key,
        serverSetting.sealed,
        prefix,
        (row) => `setting:${row.key}`,
      ),
      this.column(
        "ai-provider",
        aiProvider,
        aiProvider.id,
        aiProvider.apiKey,
        prefix,
        (row) => `ai-provider:${row.key}`,
      ),
      this.column(
        "transcription-provider",
        transcriptionProvider,
        transcriptionProvider.id,
        transcriptionProvider.apiKey,
        prefix,
        (row) => `transcription-provider:${row.key}`,
      ),
      this.column(
        "webhook",
        webhookEndpoint,
        webhookEndpoint.id,
        webhookEndpoint.secret,
        prefix,
        (row) => `webhook:${row.key}`,
      ),
      this.column(
        "api-key",
        apiKey,
        apiKey.id,
        apiKey.signingSecret,
        prefix,
        (row) => `api-key-signing:${row.extra}`,
        apiKey.prefix,
      ),
      this.column(
        "runner-key",
        runnerKey,
        runnerKey.id,
        runnerKey.sealedSecret,
        prefix,
        (row) => `runner-key:${row.key}`,
      ),
      this.column(
        "remote-task",
        remoteTask,
        remoteTask.id,
        remoteTask.sealedKey,
        prefix,
        (row) => `remote-task-key:${row.key}`,
      ),
      this.emails("job", job, job.id, job.queue, job.payload, prefix),
      this.emails(
        "failed-job",
        failedJob,
        failedJob.id,
        failedJob.queue,
        failedJob.payload,
        prefix,
      ),
    ];

    // Better Auth's values, unless it has no versions to tell old from new
    if (authPrefix) {
      targets.push(
        this.column(
          "auth:two-factor-secret",
          twoFactor,
          twoFactor.id,
          twoFactor.secret,
          authPrefix,
          () => "",
        ),
        this.column(
          "auth:backup-codes",
          twoFactor,
          twoFactor.id,
          twoFactor.backupCodes,
          authPrefix,
          () => "",
        ),
      );
    }
    return targets;
  }

  /**
   * A text column of sealed values. `extra` is another column the context is built from (an API
   * key's prefix, a report's link id).
   */
  private column(
    name: string,
    table: PgTable,
    keyColumn: AnyPgColumn,
    valueColumn: AnyPgColumn,
    currentPrefix: string,
    contextOf: (row: { key: string; extra: string }) => string,
    extraColumn?: AnyPgColumn,
  ): Target {
    const db = this.db.primary;
    const field = propertyOf(table, valueColumn);
    return {
      name,
      batch: async (after) => {
        const rows = (await db
          .select({
            key: keyColumn,
            value: valueColumn,
            extra: extraColumn ?? keyColumn,
          })
          .from(table)
          .where(
            and(
              isNotNull(valueColumn),
              notLike(valueColumn, `${escapeLike(currentPrefix)}%`),
              after ? gt(keyColumn, after) : undefined,
            ),
          )
          .orderBy(asc(keyColumn))
          .limit(BATCH)) as Array<{
          key: string;
          value: string;
          extra: string;
        }>;
        return rows.map((row) => ({
          key: String(row.key),
          value: row.value,
          context: contextOf({
            key: String(row.key),
            extra: String(row.extra),
          }),
        }));
      },
      write: async (found, value) => {
        const updated = await db
          .update(table)
          .set({ [field]: value } as never)
          .where(and(eq(keyColumn, found.key), eq(valueColumn, found.value)))
          .returning({ key: keyColumn });
        return updated.length > 0;
      },
    };
  }

  /** Sealed emails waiting in a queue table (`payload.sealed`); running jobs are left alone. */
  private emails(
    name: string,
    table: typeof job | typeof failedJob,
    keyColumn: AnyPgColumn,
    queueColumn: AnyPgColumn,
    payloadColumn: AnyPgColumn,
    currentPrefix: string,
  ): Target {
    const db = this.db.primary;
    const sealedOf = sql<string>`(${payloadColumn}->>'sealed')`;
    const idle =
      table === job
        ? or(sql`${job.lockedUntil} is null`, sql`${job.lockedUntil} < now()`)
        : undefined;
    return {
      name,
      batch: async (after) => {
        const rows = await db
          .select({ key: keyColumn, value: sealedOf })
          .from(table)
          .where(
            and(
              eq(queueColumn, EMAIL_QUEUE),
              sql`${sealedOf} is not null`,
              sql`${sealedOf} not like ${`${escapeLike(currentPrefix)}%`}`,
              after ? gt(keyColumn, after) : undefined,
              idle,
            ),
          )
          .orderBy(asc(keyColumn))
          .limit(BATCH);
        return rows.map((row) => ({
          key: String(row.key),
          value: row.value,
          context: EMAIL_CONTEXT,
        }));
      },
      write: async (found, value) => {
        const updated = await db
          .update(table)
          .set({
            payload: sql`jsonb_set(${payloadColumn}, '{sealed}', to_jsonb(${value}::text))`,
          } as never)
          .where(and(eq(keyColumn, found.key), eq(sealedOf, found.value), idle))
          .returning({ key: keyColumn });
        return updated.length > 0;
      },
    };
  }
}

/** The property a table's column is under, which is what `update().set()` takes. */
function propertyOf(table: PgTable, column: AnyPgColumn): string {
  const entry = Object.entries(getTableColumns(table)).find(
    ([, candidate]) => candidate === column,
  );
  if (!entry) throw new Error("That column isn't in that table.");
  return entry[0];
}

/** Escapes `%`, `_` and `\` for a LIKE pattern. */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}
