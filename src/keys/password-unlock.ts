import { eq } from "drizzle-orm";
import type { AuditLog } from "../audit/audit-log.ts";
import { verifyPasswordCertificate } from "../crypto/signatures.ts";
import type { Database } from "../db/database.ts";
import { accountKey, passwordUnlock } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { Tx } from "./passkeys.ts";

// ---------- Inputs ---------- //

/** What a client sends to let the password unlock the account (crypto.md §20). */
export interface PasswordUnlockInput {
  certificate: Uint8Array;
  /** The account bundle sealed to the key the certificate names. */
  wrap: Uint8Array;
  /**
   * The password's endorsement of the account's current keys. Only a device that knows the
   * password sends one; clients from before endorsements, and rotations, don't.
   */
  endorsement?: Endorsement;
}

/** The password's signature on the account's keys at a generation, which the server can't check. */
export interface Endorsement {
  generation: number;
  signature: Uint8Array;
}

/** A rotation's password unlock, checked and ready to store; `null` when it has none. */
export type PasswordRotation =
  | (PasswordUnlockInput & {
      publicKey: Uint8Array;
    })
  | null;

/** An Ed25519 signature's length. */
const SIGNATURE_BYTES = 64;

/** Smallest and largest wrap accepted, as for passkeys: an HPKE seal of the bundle is 180 bytes. */
const MIN_WRAP_BYTES = 32 + 16;
const MAX_WRAP_BYTES = 1024;

// ---------- Password unlock ---------- //

/**
 * Lets the account's password unlock its keys on a new device (crypto.md §20). The client derives
 * an X25519 key from the export key of an OPAQUE sign-in, which only someone who knows the password
 * can work out, and stores the account bundle sealed to it with a certificate from the account
 * signing key. The server checks the certificate and keeps both; it can't open the wrap. Beside them
 * it keeps the password's endorsement of the account's keys, which it can't check either: a new
 * device checks it, so the server can't hand that device keys of its own.
 *
 * A rotation re-seals the new bundle to the same key without the password, so it must carry the
 * password unlock along whenever there is one. Resetting the password by email removes it and marks
 * the account for a rotation, since whoever knew the old password could have opened it.
 */
export class PasswordUnlock {
  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
  ) {}

  /** Whether the account's password unlocks it. */
  async isOn(userId: string): Promise<boolean> {
    const [row] = await this.db.primary
      .select({ userId: passwordUnlock.userId })
      .from(passwordUnlock)
      .where(eq(passwordUnlock.userId, userId));
    return row !== undefined;
  }

  /**
   * The stored password unlock, noting it as used, with its endorsement (`null` for one set up
   * before endorsements). 404 when the password doesn't unlock.
   */
  async get(userId: string) {
    const [row] = await this.db.primary
      .update(passwordUnlock)
      .set({ lastUsedAt: new Date() })
      .where(eq(passwordUnlock.userId, userId))
      .returning({
        publicKey: passwordUnlock.publicKey,
        certificate: passwordUnlock.certificate,
        wrap: passwordUnlock.wrap,
        generation: passwordUnlock.generation,
        endorsementGeneration: passwordUnlock.endorsementGeneration,
        endorsementSignature: passwordUnlock.endorsementSignature,
      });
    if (!row)
      throw new HttpError(
        404,
        "no_password_wrap",
        "Your password doesn't unlock your notes yet. Unlock with a passkey or your recovery key; after that, your password will.",
      );
    const { endorsementGeneration, endorsementSignature, ...unlock } = row;
    const endorsement: Endorsement | null =
      endorsementGeneration !== null && endorsementSignature !== null
        ? { generation: endorsementGeneration, signature: endorsementSignature }
        : null;
    return { ...unlock, endorsement };
  }

  /**
   * Lets the password unlock the account, or replaces what it unlocks with. The certificate must
   * be signed by the account's current signing key, and an endorsement must be of the current
   * generation; the wrap and the endorsement are stored as they came. Without an endorsement, any
   * kept before is dropped: it may be another password's.
   */
  async set(userId: string, input: PasswordUnlockInput): Promise<void> {
    // The account must have keys, and the certificate must be under the current one
    const [keys] = await this.db.primary
      .select()
      .from(accountKey)
      .where(eq(accountKey.userId, userId));
    if (!keys)
      throw HttpError.conflict(
        "Encryption isn't set up for this account yet.",
        "keys_missing",
      );
    const publicKey = await assertCertificate(
      userId,
      keys.signPk,
      input.certificate,
    );
    assertWrap(input.wrap);
    if (input.endorsement)
      assertEndorsement(input.endorsement, keys.generation);

    await this.db.primary.transaction(async (tx) => {
      // Hold the account's keys still, so a rotation can't slip in between the check and the write
      const [current] = await tx
        .select({ generation: accountKey.generation })
        .from(accountKey)
        .where(eq(accountKey.userId, userId))
        .for("update");
      if (current?.generation !== keys.generation)
        throw HttpError.conflict(
          "The account's keys changed while your password was being set up to unlock them. Try again.",
          "rotation_conflict",
        );

      // Store or replace it
      const values = {
        publicKey,
        certificate: input.certificate,
        wrap: input.wrap,
        generation: keys.generation,
        endorsementGeneration: input.endorsement?.generation ?? null,
        endorsementSignature: input.endorsement?.signature ?? null,
      };
      await tx
        .insert(passwordUnlock)
        .values({ userId, ...values })
        .onConflictDoUpdate({ target: passwordUnlock.userId, set: values });
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "password.unlock_set",
          targetType: "user",
          targetId: userId,
          after: {
            generation: keys.generation,
            endorsed: input.endorsement !== undefined,
          },
        },
        tx,
      );
    });
  }

  /**
   * Stops the password unlocking the account. `reason` says why for the audit log: a device found
   * its certificate doesn't verify, or the password changed or was reset. When it unlocked and `rotate` is set, the
   * account is marked for a rotation, which the next desktop device online carries out.
   */
  async remove(
    userId: string,
    reason: "unverified" | "changed" | "reset",
    rotate: boolean,
  ): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      // Remove it, noting whether there was one
      const removed = await tx
        .delete(passwordUnlock)
        .where(eq(passwordUnlock.userId, userId))
        .returning({ userId: passwordUnlock.userId });
      if (removed.length === 0) return;

      // Whoever knew the old password could have opened the old bundle
      if (rotate)
        await tx
          .update(accountKey)
          .set({ rotationPending: true })
          .where(eq(accountKey.userId, userId));
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "password.unlock_remove",
          targetType: "user",
          targetId: userId,
          before: { reason, rotate },
        },
        tx,
      );
    });
  }

  // ---------- Rotation ---------- //

  /**
   * Checks the password unlock a rotation carries (crypto.md §15): required while the password
   * unlocks, re-certified under the new signing key for the same key as now.
   */
  async checkRotation(
    userId: string,
    newSignPk: Uint8Array,
    input: PasswordUnlockInput | undefined,
  ): Promise<PasswordRotation> {
    // What unlocks now decides what the rotation must carry
    const [current] = await this.db.primary
      .select({ publicKey: passwordUnlock.publicKey })
      .from(passwordUnlock)
      .where(eq(passwordUnlock.userId, userId));
    if (!current) {
      if (input)
        throw HttpError.badRequest(
          "The password doesn't unlock this account, so the new keys can't carry it.",
          "bad_rotation",
        );
      return null;
    }
    if (!input)
      throw HttpError.badRequest(
        "The new keys must stay unlockable with the password. Update the app and try again.",
        "bad_rotation",
      );

    // Same key as now, certified by the new signing key
    const publicKey = await assertCertificate(
      userId,
      newSignPk,
      input.certificate,
    );
    if (!Buffer.from(publicKey).equals(Buffer.from(current.publicKey)))
      throw HttpError.badRequest(
        "The password's certificate in the new keys names a different key.",
        "bad_rotation",
      );
    assertWrap(input.wrap);
    return { ...input, publicKey };
  }

  /**
   * Stores a checked rotation inside the rotation's transaction. A password unlock added or
   * removed since the check is left as it is now only if it still names the same key.
   */
  async applyRotation(
    tx: Tx,
    userId: string,
    generation: number,
    rotation: PasswordRotation,
  ): Promise<void> {
    // Nothing to carry: anything set up since the check belongs to the old keys
    if (!rotation) {
      await tx.delete(passwordUnlock).where(eq(passwordUnlock.userId, userId));
      return;
    }

    // Follow the new keys; the endorsement stays, since only the password can make one
    await tx
      .update(passwordUnlock)
      .set({
        certificate: rotation.certificate,
        wrap: rotation.wrap,
        generation,
      })
      .where(eq(passwordUnlock.userId, userId));
  }
}

// ---------- Checks ---------- //

/**
 * Throws unless the certificate is signed by `accountSignPk` for this account and names a usable
 * key. Returns the key it names.
 */
async function assertCertificate(
  userId: string,
  accountSignPk: Uint8Array,
  certificate: Uint8Array,
): Promise<Uint8Array> {
  // Signed by the account's key
  const fields = await verifyPasswordCertificate(certificate, accountSignPk);
  if (!fields)
    throw HttpError.badRequest(
      "The password's certificate isn't signed by the account's key.",
      "bad_certificate",
    );

  // For this account, with a real key
  if (fields.accountId !== userId.toLowerCase())
    throw HttpError.badRequest(
      "The password's certificate is for a different account.",
      "bad_certificate",
    );
  if (fields.publicKey.every((byte) => byte === 0))
    throw HttpError.badRequest(
      "The password's certificate names a key that can't be used.",
      "bad_certificate",
    );
  return fields.publicKey;
}

/**
 * An endorsement signs the account's keys as they are now; the server can't check the signature,
 * only its size.
 */
function assertEndorsement(endorsement: Endorsement, generation: number): void {
  if (endorsement.generation !== generation)
    throw HttpError.badRequest(
      "The password's endorsement is for other keys than the account's current ones. Try again.",
      "bad_endorsement",
    );
  if (endorsement.signature.byteLength !== SIGNATURE_BYTES)
    throw HttpError.badRequest(
      "The password's endorsement has the wrong size.",
      "bad_endorsement",
    );
}

/** A password wrap has the size of a sealed bundle. */
function assertWrap(wrap: Uint8Array): void {
  if (wrap.byteLength < MIN_WRAP_BYTES || wrap.byteLength > MAX_WRAP_BYTES)
    throw HttpError.badRequest(
      "The password's sealed keys have the wrong size.",
    );
}
