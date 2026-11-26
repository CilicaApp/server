import { and, count, desc, eq, inArray, notInArray } from "drizzle-orm";
import type { AuditLog } from "../audit/audit-log.ts";
import {
  credentialHash,
  verifyPasskeyCertificate,
} from "../crypto/signatures.ts";
import type { Database, Db } from "../db/database.ts";
import { accountKey, passkey, passkeyUnlock } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";

// ---------- Inputs ---------- //

/** A transaction handle, as `Db.transaction` passes it. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** What a client sends to let a passkey unlock the account (crypto.md §11). */
export interface PasskeyUnlockInput {
  certificate: Uint8Array;
  /** The account bundle sealed to the key the certificate names. */
  wrap: Uint8Array;
}

/** One passkey that keeps unlocking after a rotation, re-certified and re-wrapped. */
export interface RotatedPasskeyInput extends PasskeyUnlockInput {
  id: string;
}

/** Passkeys a rotation keeps, checked and ready to store. Every other unlock row goes. */
export interface PasskeyRotation {
  kept: Array<RotatedPasskeyInput & { publicKey: Uint8Array }>;
}

/**
 * Smallest and largest wrap accepted. An HPKE seal of the 132-byte bundle is 180 bytes
 * (`enc(32) || ciphertext(132) || tag(16)`); the ceiling leaves room for a later bundle version.
 */
const MIN_WRAP_BYTES = 32 + 16;
const MAX_WRAP_BYTES = 1024;

// ---------- Passkey unlock ---------- //

/**
 * Passkeys that can unlock the account (crypto.md §11). The passkeys themselves are Better Auth's
 * and also sign in; this adds, per passkey, a certificate signed by the account signing key and
 * the account bundle sealed to the passkey's key, which only that passkey's PRF output opens.
 *
 * The server checks every certificate before storing it, so a session alone can't make the
 * account's keys get sealed to a key the account never certified. Removing a passkey that
 * unlocked marks the account for a rotation, since whoever held it could have opened the bundle.
 */
export class PasskeyUnlock {
  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
  ) {}

  /** The account's passkeys, newest first, each with its unlock details when it unlocks. */
  async list(userId: string) {
    const rows = await this.db.primary
      .select({
        id: passkey.id,
        name: passkey.name,
        credentialId: passkey.credentialID,
        createdAt: passkey.createdAt,
        backedUp: passkey.backedUp,
        publicKey: passkeyUnlock.publicKey,
        certificate: passkeyUnlock.certificate,
        generation: passkeyUnlock.generation,
        lastUsedAt: passkeyUnlock.lastUsedAt,
      })
      .from(passkey)
      .leftJoin(passkeyUnlock, eq(passkeyUnlock.passkeyId, passkey.id))
      .where(eq(passkey.userId, userId))
      .orderBy(desc(passkey.createdAt));
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      credentialId: row.credentialId,
      createdAt: row.createdAt,
      backedUp: row.backedUp,
      unlock:
        row.publicKey && row.certificate && row.generation !== null
          ? {
              publicKey: row.publicKey,
              certificate: row.certificate,
              generation: row.generation,
              lastUsedAt: row.lastUsedAt,
            }
          : null,
    }));
  }

  /** How many of the account's passkeys unlock it. */
  async count(userId: string): Promise<number> {
    const [row] = await this.db.primary
      .select({ count: count() })
      .from(passkeyUnlock)
      .where(eq(passkeyUnlock.userId, userId));
    return row?.count ?? 0;
  }

  /**
   * Lets one of the account's passkeys unlock it, or replaces what it unlocks with. The
   * certificate must be signed by the account's current signing key for this passkey's
   * credential; the wrap is stored as it came.
   */
  async allow(
    userId: string,
    passkeyId: string,
    input: PasskeyUnlockInput,
  ): Promise<void> {
    // The passkey must be this account's, and the account must have keys
    const owned = await this.owned(userId, passkeyId);
    const [keys] = await this.db.primary
      .select()
      .from(accountKey)
      .where(eq(accountKey.userId, userId));
    if (!keys)
      throw HttpError.conflict(
        "Encryption isn't set up for this account yet.",
        "keys_missing",
      );
    const publicKey = await this.assertCertificate(
      userId,
      keys.signPk,
      owned.credentialId,
      input.certificate,
    );
    assertWrap(input.wrap);

    await this.db.primary.transaction(async (tx) => {
      // Hold the account's keys still, so a rotation can't slip in between the check and the write
      const [current] = await tx
        .select({ generation: accountKey.generation })
        .from(accountKey)
        .where(eq(accountKey.userId, userId))
        .for("update");
      if (current?.generation !== keys.generation)
        throw HttpError.conflict(
          "The account's keys changed while this passkey was being set up. Try again.",
          "rotation_conflict",
        );

      // Store or replace the certificate and wrap
      const values = {
        publicKey,
        certificate: input.certificate,
        wrap: input.wrap,
        generation: keys.generation,
      };
      await tx
        .insert(passkeyUnlock)
        .values({ passkeyId, userId, ...values })
        .onConflictDoUpdate({ target: passkeyUnlock.passkeyId, set: values });
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "passkey.unlock_add",
          targetType: "passkey",
          targetId: passkeyId,
          after: { name: owned.name, generation: keys.generation },
        },
        tx,
      );
    });
  }

  /**
   * The wrap for the account's passkey with this credential id, noting it as used. 404 when that
   * passkey doesn't unlock the account.
   */
  async wrapFor(userId: string, credentialId: string) {
    const [row] = await this.db.primary
      .select({
        passkeyId: passkeyUnlock.passkeyId,
        wrap: passkeyUnlock.wrap,
        generation: passkeyUnlock.generation,
      })
      .from(passkeyUnlock)
      .innerJoin(passkey, eq(passkey.id, passkeyUnlock.passkeyId))
      .where(
        and(
          eq(passkeyUnlock.userId, userId),
          eq(passkey.userId, userId),
          eq(passkey.credentialID, credentialId),
        ),
      );
    if (!row)
      throw new HttpError(
        404,
        "no_passkey_wrap",
        "This passkey doesn't unlock your notes. Unlock with another device or your recovery key instead.",
      );

    // Note the use, so people can tell which passkeys they rely on
    await this.db.primary
      .update(passkeyUnlock)
      .set({ lastUsedAt: new Date() })
      .where(eq(passkeyUnlock.passkeyId, row.passkeyId));
    return row;
  }

  /**
   * Removes one of the account's passkeys: it stops signing in and unlocking. When it unlocked,
   * the account is marked for a rotation, which the next desktop device online carries out.
   */
  async remove(userId: string, passkeyId: string): Promise<void> {
    const owned = await this.owned(userId, passkeyId);
    await this.db.primary.transaction(async (tx) => {
      // Mark and audit first, while the unlock row still says whether it unlocked
      await this.noteRemoval(tx, userId, passkeyId, owned.name);

      // The unlock row goes with the passkey
      await tx
        .delete(passkey)
        .where(and(eq(passkey.id, passkeyId), eq(passkey.userId, userId)));
    });
  }

  /**
   * Called just before Better Auth's own endpoint deletes one of the account's passkeys, so a
   * removal there marks the account for a rotation as `remove` does. Better Auth deletes the row
   * afterwards; a passkey that isn't this account's is left for Better Auth to refuse.
   */
  async beforeRemoval(userId: string, passkeyId: string): Promise<void> {
    const [owned] = await this.db.primary
      .select({ name: passkey.name })
      .from(passkey)
      .where(and(eq(passkey.id, passkeyId), eq(passkey.userId, userId)));
    if (!owned) return;
    await this.db.primary.transaction((tx) =>
      this.noteRemoval(tx, userId, passkeyId, owned.name),
    );
  }

  /**
   * Records a passkey's removal: marks the account for a rotation when the passkey unlocked it,
   * and writes the audit entry. Runs before the passkey row is deleted.
   */
  private async noteRemoval(
    tx: Tx,
    userId: string,
    passkeyId: string,
    name: string | null,
  ): Promise<void> {
    // Whether it unlocked decides whether the keys must move on
    const [unlocked] = await tx
      .select({ passkeyId: passkeyUnlock.passkeyId })
      .from(passkeyUnlock)
      .where(eq(passkeyUnlock.passkeyId, passkeyId));
    if (unlocked)
      await tx
        .update(accountKey)
        .set({ rotationPending: true })
        .where(eq(accountKey.userId, userId));
    await this.audit.record(
      { type: "user", id: userId },
      {
        action: "passkey.remove",
        targetType: "passkey",
        targetId: passkeyId,
        before: { name, unlocked: unlocked !== undefined },
      },
      tx,
    );
  }

  // ---------- Rotation ---------- //

  /**
   * Checks the passkeys a rotation keeps (crypto.md §15): each must be one of the account's
   * passkeys that unlocks it now, named once, with a certificate signed by the new signing key.
   */
  async checkRotation(
    userId: string,
    newSignPk: Uint8Array,
    inputs: RotatedPasskeyInput[],
  ): Promise<PasskeyRotation> {
    // The passkeys that unlock now, by id
    const ids = inputs.map((input) => input.id);
    if (new Set(ids).size !== ids.length)
      throw HttpError.badRequest(
        "Each passkey can only be in the new keys once.",
        "bad_rotation",
      );
    const unlocking =
      ids.length === 0
        ? []
        : await this.db.primary
            .select({
              id: passkeyUnlock.passkeyId,
              credentialId: passkey.credentialID,
            })
            .from(passkeyUnlock)
            .innerJoin(passkey, eq(passkey.id, passkeyUnlock.passkeyId))
            .where(
              and(
                eq(passkeyUnlock.userId, userId),
                eq(passkey.userId, userId),
                inArray(passkeyUnlock.passkeyId, ids),
              ),
            );
    const credentials = new Map(unlocking.map((row) => [row.id, row]));

    // Each one re-certified under the new key, with its new wrap
    const kept: PasskeyRotation["kept"] = [];
    for (const input of inputs) {
      const found = credentials.get(input.id);
      if (!found)
        throw HttpError.badRequest(
          "A passkey in the new keys doesn't unlock this account.",
          "bad_rotation",
        );
      const publicKey = await this.assertCertificate(
        userId,
        newSignPk,
        found.credentialId,
        input.certificate,
      );
      assertWrap(input.wrap);
      kept.push({ ...input, publicKey });
    }
    return { kept };
  }

  /**
   * Stores a checked rotation inside the rotation's transaction: the kept passkeys move to the
   * new generation, and every other one stops unlocking (it can still sign in).
   */
  async applyRotation(
    tx: Tx,
    userId: string,
    generation: number,
    rotation: PasskeyRotation,
  ): Promise<void> {
    // Passkeys left out stop unlocking, including any added since the check
    const keptIds = rotation.kept.map((row) => row.id);
    await tx
      .delete(passkeyUnlock)
      .where(
        keptIds.length > 0
          ? and(
              eq(passkeyUnlock.userId, userId),
              notInArray(passkeyUnlock.passkeyId, keptIds),
            )
          : eq(passkeyUnlock.userId, userId),
      );

    // The rest follow the new keys
    for (const row of rotation.kept)
      await tx
        .update(passkeyUnlock)
        .set({
          publicKey: row.publicKey,
          certificate: row.certificate,
          wrap: row.wrap,
          generation,
        })
        .where(eq(passkeyUnlock.passkeyId, row.id));
  }

  // ---------- Checks ---------- //

  /** One of the account's passkeys, or 404. */
  private async owned(userId: string, passkeyId: string) {
    const [row] = await this.db.primary
      .select({ name: passkey.name, credentialId: passkey.credentialID })
      .from(passkey)
      .where(and(eq(passkey.id, passkeyId), eq(passkey.userId, userId)));
    if (!row) throw HttpError.notFound("That passkey isn't on this account.");
    return row;
  }

  /**
   * Throws unless the certificate is signed by `accountSignPk` for this account and this
   * credential, and names a usable key. Returns the passkey key it names.
   */
  private async assertCertificate(
    userId: string,
    accountSignPk: Uint8Array,
    credentialId: string,
    certificate: Uint8Array,
  ): Promise<Uint8Array> {
    // Signed by the account's key
    const fields = await verifyPasskeyCertificate(certificate, accountSignPk);
    if (!fields)
      throw HttpError.badRequest(
        "This passkey's certificate isn't signed by the account's key.",
        "bad_certificate",
      );

    // For this account and this passkey, with a real key
    if (fields.accountId !== userId.toLowerCase())
      throw HttpError.badRequest(
        "This passkey's certificate is for a different account.",
        "bad_certificate",
      );
    if (
      !Buffer.from(fields.credentialHash).equals(
        await credentialHash(credentialId),
      )
    )
      throw HttpError.badRequest(
        "This passkey's certificate is for a different passkey.",
        "bad_certificate",
      );
    if (fields.publicKey.every((byte) => byte === 0))
      throw HttpError.badRequest(
        "This passkey's certificate names a key that can't be used.",
        "bad_certificate",
      );
    return fields.publicKey;
  }
}

// ---------- Helpers ---------- //

/** A passkey wrap has the size of a sealed bundle. */
function assertWrap(wrap: Uint8Array): void {
  if (wrap.byteLength < MIN_WRAP_BYTES || wrap.byteLength > MAX_WRAP_BYTES)
    throw HttpError.badRequest(
      "The passkey's sealed keys have the wrong size.",
    );
}
