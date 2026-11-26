import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { SecretBox } from "../crypto/secret-box.ts";
import type { Database } from "../db/database.ts";
import { remoteTask, runnerKey } from "../db/schema/index.ts";
import type { RunnerBinary } from "./runner-binary.ts";

/** The runner's published keys, as clients pin them. */
export interface PublicRunner {
  id: string;
  keyId: string;
  encPk: Uint8Array;
  signPk: Uint8Array;
  createdAt: Date;
}

/** Postgres advisory lock id for creating the first runner key, so two nodes don't both make one. */
const CREATE_LOCK = 0x5ca1_7a51;

/**
 * The task runner's identity (plan §12): created by the runner binary, sealed with the server's
 * `SecretBox` at once, and published so clients can seal task keys to it and check what it signs.
 * The secret is opened only to hand to a runner process for one job.
 */
export class RunnerKeys {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly audit: AuditLog,
  ) {}

  /** The active runner key, or `null` before one was made. */
  async active(): Promise<PublicRunner | null> {
    const [row] = await this.db.primary
      .select({
        id: runnerKey.id,
        keyId: runnerKey.keyId,
        encPk: runnerKey.encPk,
        signPk: runnerKey.signPk,
        createdAt: runnerKey.createdAt,
      })
      .from(runnerKey)
      .where(isNull(runnerKey.retiredAt))
      .orderBy(desc(runnerKey.createdAt))
      .limit(1);
    return row ?? null;
  }

  /** The active key, making the first one with `binary` when there's none yet. */
  async ensure(binary: RunnerBinary): Promise<PublicRunner> {
    const existing = await this.active();
    if (existing) return existing;
    const generated = await binary.keygen();
    await this.db.primary.transaction(async (tx) => {
      // Only one node makes the first key
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${CREATE_LOCK})`);
      const [current] = await tx
        .select({ id: runnerKey.id })
        .from(runnerKey)
        .where(isNull(runnerKey.retiredAt))
        .limit(1);
      if (current) return;
      await tx.insert(runnerKey).values(await this.sealed(generated));
    });
    return (await this.active())!;
  }

  /**
   * Retires the active key and makes a new one. Every task key sealed to the old key stops
   * working: those tasks wait until their owners allow the new key. Audited.
   */
  async rotate(binary: RunnerBinary, actor: Actor): Promise<PublicRunner> {
    const generated = await binary.keygen();
    const values = await this.sealed(generated);
    await this.db.primary.transaction(async (tx) => {
      const [before] = await tx
        .select({ id: runnerKey.id, keyId: runnerKey.keyId })
        .from(runnerKey)
        .where(isNull(runnerKey.retiredAt))
        .limit(1);
      await tx
        .update(runnerKey)
        .set({ retiredAt: new Date() })
        .where(isNull(runnerKey.retiredAt));
      await tx.insert(runnerKey).values(values);
      if (before)
        await tx
          .update(remoteTask)
          .set({ reason: "runner_key_changed", updatedAt: new Date() })
          .where(eq(remoteTask.runnerKeyId, before.id));
      await this.audit.record(
        actor,
        {
          action: "remote_tasks.runner_key.rotate",
          targetType: "runner_key",
          targetId: values.id,
          before: before ? { keyId: before.keyId } : undefined,
          after: { keyId: values.keyId },
        },
        tx,
      );
    });
    return (await this.active())!;
  }

  /** The secret identity of runner key `id`, for one job. Only while the key is active. */
  async secret(id: string): Promise<string> {
    const [row] = await this.db.primary
      .select({ sealedSecret: runnerKey.sealedSecret })
      .from(runnerKey)
      .where(and(eq(runnerKey.id, id), isNull(runnerKey.retiredAt)));
    if (!row) throw new Error("That runner key isn't active.");
    return this.box.open(row.sealedSecret, `runner-key:${id}`);
  }

  /** A new key's row, its secret sealed and bound to its id. */
  private async sealed(generated: Awaited<ReturnType<RunnerBinary["keygen"]>>) {
    return {
      id: generated.id,
      keyId: generated.keyId.toLowerCase(),
      encPk: new Uint8Array(Buffer.from(generated.encPk, "base64url")),
      signPk: new Uint8Array(Buffer.from(generated.signPk, "base64url")),
      sealedSecret: await this.box.seal(
        generated.identity,
        `runner-key:${generated.id}`,
      ),
    };
  }
}
