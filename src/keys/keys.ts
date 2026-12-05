import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import type { AuditLog } from "../audit/audit-log.ts";
import type { Auth } from "../auth/auth.ts";
import { deriveKey, hmacHex, safeEqual } from "../crypto/secret-box.ts";
import {
  deviceCertificateMessage,
  deviceRebindMessage,
  deviceRemovalMessage,
  ROLE,
  spaceGrantMessage,
  verifyEd25519,
  verifyRotation,
} from "../crypto/signatures.ts";
import type { Database, Db } from "../db/database.ts";
import { lockActorId } from "../db/locks.ts";
import {
  accountKey,
  accountKeyHandoff,
  accountRotation,
  device,
  keyStartOver,
  linkGuest,
  recoveryWrap,
  space,
  spaceEpochChain,
  spaceGrant,
  spaceMember,
  session,
  user,
} from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import {
  assertReachesPersonal,
  type WebEditorScope,
} from "../web-editor/access.ts";
import type { PasskeyUnlock, RotatedPasskeyInput } from "./passkeys.ts";
import type { PasswordUnlock, PasswordUnlockInput } from "./password-unlock.ts";

// ---------- Inputs ---------- //

/** A device's public description, as a client submits it. */
export interface DeviceInput {
  id: string;
  name: string;
  platform: string;
  signPk: Uint8Array;
  encPk: Uint8Array;
}

/** A device plus its certificate, signed by the account signing key. */
export interface CertifiedDeviceInput extends DeviceInput {
  certificate: Uint8Array;
  certifiedAtMs: number;
}

/** A sealed, signed copy of a space key for one member (crypto.md §4). */
export interface GrantInput {
  userId: string;
  role: number;
  wrapped: Uint8Array;
  signature: Uint8Array;
}

/** Everything the first device publishes when it sets up encryption for the account. */
export interface InitializeInput {
  signPk: Uint8Array;
  encPk: Uint8Array;
  recoveryWrap: Uint8Array;
  /** 1 for the account keys under the recovery secret (§3), 2 for the sealed bundle (§3 v2). */
  recoveryVersion?: number;
  device: CertifiedDeviceInput;
  personalSpace: { id: string; grant: Omit<GrantInput, "userId" | "role"> };
}

/** What a device publishes when it moves the account to new keys (crypto.md §15). */
export interface AccountRotationInput {
  statement: Uint8Array;
  /** New certificates, under the new signing key, for every current device. */
  devices: Array<{
    id: string;
    certificate: Uint8Array;
    certifiedAtMs: number;
  }>;
  /** The new bundle sealed to each current device but the acting one. */
  handoffs: Array<{ deviceId: string; sealed: Uint8Array }>;
  /** The bundle sealed to the recovery key (§3 v2), or `null` when this device can't make one. */
  recoveryWrap: Uint8Array | null;
  /** Passkeys that keep unlocking, re-certified under the new key (§11). Any left out stop. */
  passkeys: RotatedPasskeyInput[];
  /**
   * The password unlock re-certified under the new key and sealed to the same key as now (§20).
   * Required while the password unlocks the account.
   */
  password?: PasswordUnlockInput;
  /** The personal space's next epoch, granted to the new account key. */
  personalSpace: {
    epoch: number;
    grant: { wrapped: Uint8Array; signature: Uint8Array };
    wrappedPrevious: Uint8Array;
  };
}

/**
 * The removing device's signed statement that it removed a device (crypto.md §21): when it signed,
 * and its signature over `deviceRemovalMessage`.
 */
export interface RemovalInput {
  atMs: number;
  signature: Uint8Array;
}

/** How long a rebind challenge stays valid. */
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/** Largest wrapped value accepted (sealed keys are well under this). */
const MAX_WRAPPED_BYTES = 4096;

// ---------- Keys ---------- //

/**
 * The key directory, devices, recovery wraps and space keys (plan §6, phase 2).
 *
 * The server only ever holds public keys, signatures and sealed blobs it can't open. What it adds
 * is checking: device certificates must verify under the account's signing key, grants must be
 * signed by a current device, and every device request must come from that device's own session.
 * That way a stolen session on its own can't add a device or give itself a key.
 */
export class Keys {
  private constructor(
    private readonly db: Database,
    private readonly auth: Auth,
    private readonly audit: AuditLog,
    private readonly passkeys: PasskeyUnlock,
    private readonly password: PasswordUnlock,
    private readonly challengeKey: Uint8Array<ArrayBuffer>,
  ) {}

  /** Builds the service, deriving the rebind-challenge key from the master key. */
  static async create(
    db: Database,
    auth: Auth,
    audit: AuditLog,
    passkeys: PasskeyUnlock,
    password: PasswordUnlock,
    masterKey: Uint8Array<ArrayBuffer>,
  ): Promise<Keys> {
    return new Keys(
      db,
      auth,
      audit,
      passkeys,
      password,
      await deriveKey(masterKey, "device-rebind-challenge"),
    );
  }

  /**
   * The account's key state: public keys (if set up), whether a recovery wrap exists, how many
   * passkeys unlock it, whether the password does, and whether a rotation is owed, when it last started over (so a device that
   * pinned older keys can tell that from keys that changed), and devices.
   */
  async status(userId: string) {
    const [keys] = await this.db.primary
      .select()
      .from(accountKey)
      .where(eq(accountKey.userId, userId));
    const [recovery] = await this.db.primary
      .select({ userId: recoveryWrap.userId, version: recoveryWrap.version })
      .from(recoveryWrap)
      .where(eq(recoveryWrap.userId, userId));
    const [startOver] = await this.db.primary
      .select({ at: keyStartOver.at })
      .from(keyStartOver)
      .where(eq(keyStartOver.userId, userId));
    return {
      account: keys
        ? {
            signPk: keys.signPk,
            encPk: keys.encPk,
            generation: keys.generation,
            rotations: await this.rotations(userId),
          }
        : null,
      hasRecovery: recovery !== undefined,
      recoveryVersion: recovery?.version ?? null,
      passkeys: await this.passkeys.count(userId),
      passwordUnlock: await this.password.isOn(userId),
      rotationPending: keys?.rotationPending ?? false,
      startedOverAt: startOver?.at.toISOString() ?? null,
      devices: await this.devices(userId),
      removedDevices: await this.removedDevices(userId),
    };
  }

  /**
   * The account's rotation statements, oldest first (crypto.md §15), each with the keys it moved
   * from, so certificates signed by an older generation can still be checked.
   */
  async rotations(userId: string) {
    return this.db.primary
      .select({
        statement: accountRotation.statement,
        previous: accountRotation.previous,
      })
      .from(accountRotation)
      .where(eq(accountRotation.userId, userId))
      .orderBy(asc(accountRotation.generation));
  }

  /**
   * Devices that were removed, with their certificates, when, and the removing device's signed
   * statement (`null` for removals made before statements existed). Clients still need these keys
   * to verify what those devices wrote before they were removed; anything newer is refused by the
   * server anyway, since a removed device's session is ended. Clients treat a device as removed
   * only on a statement that verifies (crypto.md §21).
   */
  async removedDevices(userId: string) {
    const rows = await this.db.primary
      .select({
        id: device.id,
        name: device.name,
        signPk: device.signPk,
        encPk: device.encPk,
        certificate: device.certificate,
        certifiedAtMs: device.certifiedAtMs,
        generation: device.generation,
        revokedAt: device.revokedAt,
        removedBy: device.removedBy,
        removedAtMs: device.removedAtMs,
        removalSignature: device.removalSignature,
      })
      .from(device)
      .where(and(eq(device.userId, userId), isNotNull(device.revokedAt)))
      .orderBy(desc(device.revokedAt));

    // The statement as one value, or null when the row has none
    return rows.map(({ removedBy, removedAtMs, removalSignature, ...row }) => ({
      ...row,
      removal:
        removedBy !== null && removedAtMs !== null && removalSignature !== null
          ? {
              deviceId: removedBy,
              atMs: removedAtMs,
              signature: removalSignature,
            }
          : null,
    }));
  }

  /** The account's devices that haven't been removed, newest first. */
  async devices(userId: string) {
    return this.db.primary
      .select({
        id: device.id,
        name: device.name,
        platform: device.platform,
        signPk: device.signPk,
        encPk: device.encPk,
        certificate: device.certificate,
        certifiedAtMs: device.certifiedAtMs,
        generation: device.generation,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
      })
      .from(device)
      .where(and(eq(device.userId, userId), isNull(device.revokedAt)))
      .orderBy(desc(device.createdAt));
  }

  // ---------- First device ---------- //

  /**
   * Sets up encryption for an account from its first device: publishes the account's public keys,
   * stores the recovery wrap, registers the device and creates the personal space. All or nothing.
   */
  async initialize(
    userId: string,
    sessionId: string,
    input: InitializeInput,
  ): Promise<void> {
    // Check every signature before writing anything
    assertKey(input.signPk, "account signing key");
    assertKey(input.encPk, "account encryption key");
    assertWrapped(input.recoveryWrap);
    await this.assertCertificate(userId, input.signPk, input.device);
    await this.assertGrant(
      input.personalSpace.id,
      0,
      { ...input.personalSpace.grant, userId, role: ROLE.owner },
      { id: input.device.id, signPk: input.device.signPk },
    );
    await this.db.primary.transaction(async (tx) => {
      // Refuse a second set-up: account keys never change once published
      const inserted = await tx
        .insert(accountKey)
        .values({ userId, signPk: input.signPk, encPk: input.encPk })
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0)
        throw HttpError.conflict(
          "Encryption is already set up for this account. Add this device from one of your other devices, or use your recovery key.",
          "keys_exist",
        );

      // The device's id is its own, and stays so until this commits
      await this.assertNewDevice(input.device.id, tx);

      // Recovery wrap, first device, personal space with its owner grant
      await tx.insert(recoveryWrap).values({
        userId,
        wrapped: input.recoveryWrap,
        version: recoveryVersion(input.recoveryVersion),
      });
      await tx
        .insert(device)
        .values({ ...deviceRow(userId, input.device), sessionId });
      await tx.insert(space).values({
        id: input.personalSpace.id,
        kind: "personal",
        ownerId: userId,
        epoch: 0,
      });
      await tx.insert(spaceGrant).values({
        spaceId: input.personalSpace.id,
        userId,
        epoch: 0,
        role: ROLE.owner,
        wrapped: input.personalSpace.grant.wrapped,
        grantedBy: input.device.id,
        signature: input.personalSpace.grant.signature,
      });
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "keys.initialize",
          targetType: "user",
          targetId: userId,
          after: { deviceId: input.device.id },
        },
        tx,
      );
    });
  }

  // ---------- Recovery ---------- //

  /** The account keys wrapped by the recovery secret, for a signed-in device that has the recovery key. */
  async recovery(userId: string): Promise<Uint8Array> {
    const [row] = await this.db.primary
      .select()
      .from(recoveryWrap)
      .where(eq(recoveryWrap.userId, userId));
    if (!row)
      throw HttpError.notFound("This account has no recovery key set up.");
    return row.wrapped;
  }

  /**
   * Registers a device that unlocked the account with the recovery key and certified itself with
   * the recovered account signing key.
   */
  async registerRecovered(
    userId: string,
    sessionId: string,
    input: CertifiedDeviceInput,
  ): Promise<void> {
    const [keys] = await this.db.primary
      .select()
      .from(accountKey)
      .where(eq(accountKey.userId, userId));
    if (!keys)
      throw HttpError.conflict(
        "Encryption isn't set up for this account yet.",
        "keys_missing",
      );
    await this.assertCertificate(userId, keys.signPk, input);

    await this.db.primary.transaction(async (tx) => {
      // The device's id is its own, and stays so until this commits
      await this.assertNewDevice(input.id, tx);
      await tx.insert(device).values({
        ...deviceRow(userId, input),
        generation: keys.generation,
        sessionId,
      });
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "device.recover",
          targetType: "device",
          targetId: input.id,
          after: { name: input.name },
        },
        tx,
      );
    });
  }

  /** Replaces the recovery wrap after the person makes a new recovery key on a device. */
  async replaceRecovery(
    userId: string,
    deviceId: string,
    wrapped: Uint8Array,
    version?: number,
  ): Promise<void> {
    assertWrapped(wrapped);
    const v = recoveryVersion(version);
    await this.db.primary.transaction(async (tx) => {
      await tx
        .insert(recoveryWrap)
        .values({ userId, wrapped, version: v })
        .onConflictDoUpdate({
          target: recoveryWrap.userId,
          set: { wrapped, version: v, updatedAt: new Date() },
        });
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "recovery.replace",
          targetType: "user",
          targetId: userId,
          after: { deviceId },
        },
        tx,
      );
    });
  }

  // ---------- Device sessions ---------- //

  /**
   * Resolves the device a request claims to come from. It must belong to the account, not be
   * removed, and be bound to this very session. Returns `null` when it isn't.
   */
  async deviceForSession(userId: string, deviceId: string, sessionId: string) {
    const [row] = await this.db.primary
      .select({
        id: device.id,
        platform: device.platform,
        signPk: device.signPk,
        lastSeenAt: device.lastSeenAt,
      })
      .from(device)
      .where(
        and(
          eq(device.id, deviceId),
          eq(device.userId, userId),
          eq(device.sessionId, sessionId),
          isNull(device.revokedAt),
        ),
      );
    if (!row) return null;

    // Note activity at most once a minute
    if (Date.now() - row.lastSeenAt.getTime() > 60_000) {
      await this.db.primary
        .update(device)
        .set({ lastSeenAt: new Date() })
        .where(eq(device.id, deviceId));
    }
    return row;
  }

  /**
   * Whether a device is still signed in with a session, for connections that outlive the request
   * that opened them: the device is on the account and bound to the session, the session hasn't
   * ended or expired, and the account isn't suspended.
   */
  async stillSignedIn(
    userId: string,
    deviceId: string,
    sessionId: string,
  ): Promise<boolean> {
    const [row] = await this.db.primary
      .select({ id: device.id })
      .from(device)
      .innerJoin(session, eq(session.id, device.sessionId))
      .innerJoin(user, eq(user.id, device.userId))
      .where(
        and(
          eq(device.id, deviceId),
          eq(device.userId, userId),
          eq(device.sessionId, sessionId),
          isNull(device.revokedAt),
          gt(session.expiresAt, new Date()),
          sql`${user.banned} is not true`,
        ),
      );
    return row !== undefined;
  }

  /** A fresh challenge for re-attaching a device to a new session: timestamp then MAC. */
  rebindChallenge(deviceId: string, sessionId: string): Uint8Array {
    const issuedAt = Buffer.alloc(8);
    issuedAt.writeBigUInt64BE(BigInt(Date.now()));
    const mac = Buffer.from(
      hmacHex(
        this.challengeKey,
        Buffer.concat([issuedAt, Buffer.from(`${deviceId}:${sessionId}`)]),
      ),
      "hex",
    );
    return new Uint8Array(Buffer.concat([issuedAt, mac]));
  }

  /**
   * Re-attaches a registered device to the session it signed in with again, after it proves it
   * still holds its device key by signing a recent challenge from this server.
   */
  async rebind(
    userId: string,
    sessionId: string,
    deviceId: string,
    challenge: Uint8Array,
    signature: Uint8Array,
  ): Promise<void> {
    // The challenge must be ours, for this device and session, and recent
    const buffer = Buffer.from(challenge);
    if (buffer.byteLength !== 40)
      throw HttpError.badRequest(
        "That challenge isn't valid. Ask for a new one.",
      );
    const issuedAt = Number(buffer.readBigUInt64BE(0));
    const expected = hmacHex(
      this.challengeKey,
      Buffer.concat([
        buffer.subarray(0, 8),
        Buffer.from(`${deviceId}:${sessionId}`),
      ]),
    );
    if (
      !safeEqual(expected, buffer.subarray(8).toString("hex")) ||
      Date.now() - issuedAt > CHALLENGE_TTL_MS
    ) {
      throw HttpError.badRequest(
        "That challenge has expired. Ask for a new one.",
      );
    }

    // The device must sign it with its own key
    const [row] = await this.db.primary
      .select()
      .from(device)
      .where(
        and(
          eq(device.id, deviceId),
          eq(device.userId, userId),
          isNull(device.revokedAt),
        ),
      );
    if (!row)
      throw HttpError.notFound(
        "This device was removed from the account. Sign in on it again and unlock with your password, a passkey or your recovery key.",
      );
    if (
      !(await verifyEd25519(
        row.signPk,
        signature,
        deviceRebindMessage(deviceId, challenge),
      ))
    ) {
      throw HttpError.forbidden("This device couldn't prove it holds its key.");
    }
    await this.db.primary
      .update(device)
      .set({ sessionId, lastSeenAt: new Date() })
      .where(eq(device.id, deviceId));
  }

  /**
   * Removes a device: it stops receiving anything new and its session ends. The acting device
   * signs that it removed it (crypto.md §21), which is kept beside the device for clients to check;
   * a statement that doesn't verify under the acting device's key is refused. The client that asked
   * then rotates the account's keys so the removed device can't read new content.
   *
   * A device removed before statements existed has none, and clients don't believe its removal; a
   * current device that remembers removing it signs one later, which is kept the same way and
   * changes nothing else.
   */
  async revoke(
    userId: string,
    actingDeviceId: string,
    deviceId: string,
    removal: RemovalInput,
  ): Promise<void> {
    // The acting device must have signed this very removal
    const acting = await this.currentDevice(userId, actingDeviceId);
    const signed = await verifyEd25519(
      acting.signPk,
      removal.signature,
      deviceRemovalMessage({
        accountId: userId,
        deviceId,
        signerDeviceId: actingDeviceId,
        signedAtMs: removal.atMs,
      }),
    );
    if (!signed)
      throw HttpError.badRequest(
        "This device couldn't prove it asked to remove that device. Try again.",
        "removal_signature",
      );

    // Mark it removed, keeping the statement
    const statement = {
      removedBy: actingDeviceId,
      removedAtMs: removal.atMs,
      removalSignature: removal.signature,
    };
    const [row] = await this.db.primary
      .update(device)
      .set({ revokedAt: new Date(), ...statement })
      .where(
        and(
          eq(device.id, deviceId),
          eq(device.userId, userId),
          isNull(device.revokedAt),
        ),
      )
      .returning({ sessionId: device.sessionId, name: device.name });
    if (!row) return this.signOldRemoval(userId, deviceId, statement);

    // End its session through Better Auth, so cached copies go too
    if (row.sessionId) {
      const ctx = await this.auth.$context;
      const [sessionRow] = await ctx.adapter.findMany<{ token: string }>({
        model: "session",
        where: [{ field: "id", value: row.sessionId }],
      });
      if (sessionRow) await ctx.internalAdapter.deleteSession(sessionRow.token);
    }
    await this.audit.record(
      { type: "user", id: userId },
      {
        action: "device.revoke",
        targetType: "device",
        targetId: deviceId,
        after: { name: row.name, by: actingDeviceId },
      },
    );
  }

  /**
   * Keeps the statement for a device removed before statements existed. 404 when the device
   * isn't on the account, or already has one.
   */
  private async signOldRemoval(
    userId: string,
    deviceId: string,
    statement: {
      removedBy: string;
      removedAtMs: number;
      removalSignature: Uint8Array;
    },
  ): Promise<void> {
    const [row] = await this.db.primary
      .update(device)
      .set(statement)
      .where(
        and(
          eq(device.id, deviceId),
          eq(device.userId, userId),
          isNotNull(device.revokedAt),
          isNull(device.removalSignature),
        ),
      )
      .returning({ name: device.name });
    if (!row) throw HttpError.notFound("That device isn't on this account.");
    await this.audit.record(
      { type: "user", id: userId },
      {
        action: "device.removal_signed",
        targetType: "device",
        targetId: deviceId,
        after: { name: row.name, by: statement.removedBy },
      },
    );
  }

  // ---------- Spaces ---------- //

  /** Spaces the person belongs to, with their newest grant and the epoch chain. */
  async spaces(userId: string) {
    const grants = await this.db.primary
      .select({
        spaceId: spaceGrant.spaceId,
        epoch: spaceGrant.epoch,
        role: spaceGrant.role,
        wrapped: spaceGrant.wrapped,
        grantedBy: spaceGrant.grantedBy,
        signature: spaceGrant.signature,
        kind: space.kind,
        currentEpoch: space.epoch,
        ownerId: space.ownerId,
      })
      .from(spaceGrant)
      .innerJoin(space, eq(space.id, spaceGrant.spaceId))
      .leftJoin(
        spaceMember,
        and(eq(spaceMember.spaceId, space.id), eq(spaceMember.userId, userId)),
      )
      .where(
        and(
          eq(spaceGrant.userId, userId),
          or(eq(space.kind, "personal"), isNotNull(spaceMember.userId)),
        ),
      )
      .orderBy(desc(spaceGrant.epoch));

    // Keep only the newest grant per space
    const newest = new Map<string, (typeof grants)[number]>();
    for (const grant of grants)
      if (!newest.has(grant.spaceId)) newest.set(grant.spaceId, grant);
    return [...newest.values()];
  }

  /**
   * The epoch chain for a space, so a member with the newest key can open older content. A
   * browser's `webScope` decides whether it reaches the personal space's.
   */
  async epochChain(userId: string, spaceId: string, webScope?: WebEditorScope) {
    if ((await this.assertMember(userId, spaceId, ROLE.viewer)) === "personal")
      assertReachesPersonal(webScope);
    return this.db.primary
      .select({
        epoch: spaceEpochChain.epoch,
        wrappedPrevious: spaceEpochChain.wrappedPrevious,
      })
      .from(spaceEpochChain)
      .where(eq(spaceEpochChain.spaceId, spaceId));
  }

  /**
   * Moves a space to its next epoch: new grants for everyone who keeps access, signed by the acting
   * device, and the previous key chained under the new one. Members left out lose access to
   * anything written from now on. Only owners and editors can rotate.
   */
  async rotate(
    userId: string,
    deviceId: string,
    spaceId: string,
    input: { epoch: number; grants: GrantInput[]; wrappedPrevious: Uint8Array },
  ): Promise<void> {
    await this.assertMember(userId, spaceId, ROLE.editor);
    assertWrapped(input.wrappedPrevious);
    const [target] = await this.db.primary
      .select({ kind: space.kind })
      .from(space)
      .where(eq(space.id, spaceId));
    if (target?.kind !== "personal")
      throw HttpError.badRequest(
        "Change a shared note's key through its sharing settings.",
      );
    const actor = await this.currentDevice(userId, deviceId);
    if (input.grants.some((grant) => grant.userId !== userId))
      throw HttpError.badRequest("A personal space only has its owner.");
    for (const grant of input.grants)
      await this.assertGrant(spaceId, input.epoch, grant, {
        id: deviceId,
        signPk: actor.signPk,
      });

    await this.db.primary.transaction(async (tx) => {
      // Move the epoch forward by exactly one, so two rotations can't race
      const [moved] = await tx
        .update(space)
        .set({ epoch: input.epoch })
        .where(and(eq(space.id, spaceId), eq(space.epoch, input.epoch - 1)))
        .returning({ id: space.id });
      if (!moved)
        throw HttpError.conflict(
          "Someone else changed this space's key at the same time. Sync and try again.",
          "epoch_conflict",
        );

      // New grants and the chain link
      await tx.insert(spaceGrant).values(
        input.grants.map((grant) => ({
          spaceId,
          userId: grant.userId,
          epoch: input.epoch,
          role: grant.role,
          wrapped: grant.wrapped,
          grantedBy: deviceId,
          signature: grant.signature,
        })),
      );
      await tx.insert(spaceEpochChain).values({
        spaceId,
        epoch: input.epoch,
        wrappedPrevious: input.wrappedPrevious,
      });
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "space.rotate",
          targetType: "space",
          targetId: spaceId,
          after: { epoch: input.epoch, members: input.grants.length },
        },
        tx,
      );
    });
  }

  // ---------- Rotating the account keys ---------- //

  /**
   * Moves the account to new keys after a device or passkey was removed (crypto.md §15), all or
   * nothing: the statement signed by the old and new keys, new certificates for every current
   * device, the new keys sealed to each of the others, the recovery wrap (or none, when the acting
   * device can't make one, so a stale one can't unlock old keys), the passkeys that keep unlocking
   * (the rest stop), and the personal space's next epoch granted to the new key. Every shared
   * space the account belongs to is marked for a new key, since its current key was sealed to
   * keys a removed device holds. Clears `rotationPending`.
   */
  async rotateAccount(
    userId: string,
    deviceId: string,
    input: AccountRotationInput,
  ): Promise<{ generation: number }> {
    // The statement must follow on from the published keys
    const [keys] = await this.db.primary
      .select()
      .from(accountKey)
      .where(eq(accountKey.userId, userId));
    if (!keys)
      throw HttpError.conflict(
        "Encryption isn't set up for this account yet.",
        "keys_missing",
      );
    const statement = await verifyRotation(input.statement, keys.signPk);
    if (
      !statement ||
      statement.accountId !== userId.toLowerCase() ||
      statement.generation !== keys.generation + 1
    )
      throw HttpError.badRequest(
        "The account's new keys aren't signed by its current keys.",
        "bad_rotation",
      );
    assertKey(statement.encPk, "account encryption key");

    // Every current device gets a certificate under the new key, and every other one its keys
    const actor = await this.currentDevice(userId, deviceId);
    const current = await this.devices(userId);
    const certificates = new Map(input.devices.map((row) => [row.id, row]));
    const handoffs = new Map(input.handoffs.map((row) => [row.deviceId, row]));
    if (
      certificates.size !== current.length ||
      handoffs.size !== current.length - 1 ||
      handoffs.has(deviceId)
    )
      throw HttpError.badRequest(
        "Every device on the account needs the new keys.",
        "bad_rotation",
      );
    for (const row of current) {
      const certificate = certificates.get(row.id);
      if (!certificate)
        throw HttpError.badRequest(
          "Every device on the account needs the new keys.",
          "bad_rotation",
        );
      await this.assertCertificate(userId, statement.signPk, {
        ...row,
        certificate: certificate.certificate,
        certifiedAtMs: certificate.certifiedAtMs,
      });
      if (row.id !== deviceId) {
        const handoff = handoffs.get(row.id);
        if (!handoff)
          throw HttpError.badRequest(
            "Every device on the account needs the new keys.",
            "bad_rotation",
          );
        assertWrapped(handoff.sealed);
      }
    }
    if (input.recoveryWrap) assertWrapped(input.recoveryWrap);

    // Passkeys that keep unlocking are certified by the new key
    const passkeys = await this.passkeys.checkRotation(
      userId,
      statement.signPk,
      input.passkeys,
    );

    // The password keeps unlocking, under the new key
    const password = await this.password.checkRotation(
      userId,
      statement.signPk,
      input.password,
    );

    // The personal space's next epoch, for the new key
    const [personal] = await this.db.primary
      .select()
      .from(space)
      .where(and(eq(space.ownerId, userId), eq(space.kind, "personal")));
    if (!personal || input.personalSpace.epoch !== personal.epoch + 1)
      throw HttpError.conflict(
        "This account's key changed at the same time. Sync and try again.",
        "epoch_conflict",
      );
    assertWrapped(input.personalSpace.wrappedPrevious);
    await this.assertGrant(
      personal.id,
      input.personalSpace.epoch,
      { ...input.personalSpace.grant, userId, role: ROLE.owner },
      actor,
    );

    await this.db.primary.transaction(async (tx) => {
      // Move the keys forward by exactly one generation
      const [moved] = await tx
        .update(accountKey)
        .set({
          signPk: statement.signPk,
          encPk: statement.encPk,
          generation: statement.generation,
          rotationPending: false,
        })
        .where(
          and(
            eq(accountKey.userId, userId),
            eq(accountKey.generation, keys.generation),
          ),
        )
        .returning({ userId: accountKey.userId });
      if (!moved)
        throw HttpError.conflict(
          "Another device changed the account's keys at the same time. Sync and try again.",
          "rotation_conflict",
        );
      await tx.insert(accountRotation).values({
        userId,
        generation: statement.generation,
        statement: input.statement,
        previous: Buffer.concat([keys.signPk, keys.encPk]),
      });

      // New certificates, and the keys for every other device to collect
      for (const row of current) {
        const certificate = certificates.get(row.id)!;
        await tx
          .update(device)
          .set({
            certificate: certificate.certificate,
            certifiedAtMs: certificate.certifiedAtMs,
            generation: statement.generation,
          })
          .where(eq(device.id, row.id));
      }
      await tx.delete(accountKeyHandoff).where(
        inArray(
          accountKeyHandoff.deviceId,
          current.map((row) => row.id),
        ),
      );
      if (handoffs.size > 0)
        await tx.insert(accountKeyHandoff).values(
          [...handoffs.values()].map((row) => ({
            deviceId: row.deviceId,
            generation: statement.generation,
            sealed: row.sealed,
          })),
        );

      // Recovery follows the new keys, or stops pointing at the old ones
      if (input.recoveryWrap)
        await tx
          .insert(recoveryWrap)
          .values({ userId, wrapped: input.recoveryWrap, version: 2 })
          .onConflictDoUpdate({
            target: recoveryWrap.userId,
            set: {
              wrapped: input.recoveryWrap,
              version: 2,
              updatedAt: new Date(),
            },
          });
      else await tx.delete(recoveryWrap).where(eq(recoveryWrap.userId, userId));

      // Passkeys follow the new keys, or stop unlocking
      await this.passkeys.applyRotation(
        tx,
        userId,
        statement.generation,
        passkeys,
      );
      await this.password.applyRotation(
        tx,
        userId,
        statement.generation,
        password,
      );

      // The personal space moves on under the new key
      const [stepped] = await tx
        .update(space)
        .set({ epoch: input.personalSpace.epoch })
        .where(and(eq(space.id, personal.id), eq(space.epoch, personal.epoch)))
        .returning({ id: space.id });
      if (!stepped)
        throw HttpError.conflict(
          "This account's key changed at the same time. Sync and try again.",
          "epoch_conflict",
        );
      await tx.insert(spaceGrant).values({
        spaceId: personal.id,
        userId,
        epoch: input.personalSpace.epoch,
        role: ROLE.owner,
        wrapped: input.personalSpace.grant.wrapped,
        grantedBy: deviceId,
        signature: input.personalSpace.grant.signature,
      });
      await tx.insert(spaceEpochChain).values({
        spaceId: personal.id,
        epoch: input.personalSpace.epoch,
        wrappedPrevious: input.personalSpace.wrappedPrevious,
      });

      // Shared spaces this account is in need a key its removed devices never saw
      await tx
        .update(space)
        .set({ rotationNeeded: true })
        .where(
          inArray(
            space.id,
            tx
              .select({ id: spaceMember.spaceId })
              .from(spaceMember)
              .where(eq(spaceMember.userId, userId)),
          ),
        );
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "keys.rotate",
          targetType: "user",
          targetId: userId,
          after: {
            generation: statement.generation,
            devices: current.length,
            recovery: input.recoveryWrap !== null,
            passkeys: passkeys.kept.length,
          },
        },
        tx,
      );
    });
    return { generation: statement.generation };
  }

  /** The newest keys sealed to this device after a rotation, if it hasn't collected them. */
  async handoff(userId: string, deviceId: string) {
    const [row] = await this.db.primary
      .select({
        generation: accountKeyHandoff.generation,
        sealed: accountKeyHandoff.sealed,
      })
      .from(accountKeyHandoff)
      .innerJoin(device, eq(device.id, accountKeyHandoff.deviceId))
      .where(
        and(
          eq(accountKeyHandoff.deviceId, deviceId),
          eq(device.userId, userId),
        ),
      )
      .orderBy(desc(accountKeyHandoff.generation))
      .limit(1);
    return row ?? null;
  }

  /** The device stored the keys of `generation`: drop what was sealed to it up to there. */
  async collectedHandoff(
    userId: string,
    deviceId: string,
    generation: number,
  ): Promise<void> {
    await this.currentDevice(userId, deviceId);
    await this.db.primary
      .delete(accountKeyHandoff)
      .where(
        and(
          eq(accountKeyHandoff.deviceId, deviceId),
          sql`${accountKeyHandoff.generation} <= ${generation}`,
        ),
      );
  }

  // ---------- Checks ---------- //

  /** Throws unless the certificate verifies under the account signing key for exactly this device. */
  private async assertCertificate(
    userId: string,
    accountSignPk: Uint8Array,
    input: CertifiedDeviceInput,
  ): Promise<void> {
    assertKey(input.signPk, "device signing key");
    assertKey(input.encPk, "device encryption key");
    assertName(input.name);
    const message = deviceCertificateMessage({
      accountId: userId,
      deviceId: input.id,
      signPk: input.signPk,
      encPk: input.encPk,
      certifiedAtMs: input.certifiedAtMs,
    });
    if (!(await verifyEd25519(accountSignPk, input.certificate, message))) {
      throw HttpError.badRequest(
        "This device's certificate isn't signed by the account's key.",
        "bad_certificate",
      );
    }
  }

  /** Throws unless the grant is well formed and signed by the granting device, which it names. */
  async assertGrant(
    spaceId: string,
    epoch: number,
    grant: GrantInput,
    granter: { id: string; signPk: Uint8Array },
  ): Promise<void> {
    assertWrapped(grant.wrapped);
    if (
      ![ROLE.viewer, ROLE.editor, ROLE.owner].includes(grant.role as 1 | 2 | 3)
    )
      throw HttpError.badRequest("Unknown role.");
    const message = await spaceGrantMessage({
      spaceId,
      epoch,
      memberId: grant.userId,
      role: grant.role,
      granterDeviceId: granter.id,
      wrapped: grant.wrapped,
    });
    if (!(await verifyEd25519(granter.signPk, grant.signature, message))) {
      throw HttpError.badRequest(
        "A key grant isn't signed by this device.",
        "bad_grant",
      );
    }
  }

  /**
   * Throws unless the person holds at least `role` in the space at its current epoch: by their
   * grant in a personal space, by their membership (and a grant) in a shared one. Returns the
   * space's kind.
   */
  private async assertMember(
    userId: string,
    spaceId: string,
    role: number,
  ): Promise<"personal" | "shared"> {
    const [row] = await this.db.primary
      .select({
        kind: space.kind,
        grantRole: spaceGrant.role,
        memberRole: spaceMember.role,
      })
      .from(spaceGrant)
      .innerJoin(
        space,
        and(
          eq(space.id, spaceGrant.spaceId),
          eq(space.epoch, spaceGrant.epoch),
        ),
      )
      .leftJoin(
        spaceMember,
        and(eq(spaceMember.spaceId, space.id), eq(spaceMember.userId, userId)),
      )
      .where(
        and(eq(spaceGrant.spaceId, spaceId), eq(spaceGrant.userId, userId)),
      );
    const held = row?.kind === "personal" ? row.grantRole : row?.memberRole;
    if (!row || held === undefined || held === null || held < role)
      throw HttpError.notFound();
    return row.kind;
  }

  /** A current (not removed) device of the account, or 403. */
  async currentDevice(userId: string, deviceId: string) {
    const row = await this.findCurrentDevice(userId, deviceId);
    if (!row) throw HttpError.forbidden();
    return row;
  }

  /** A current (not removed) device of the account with its signing key, or `null`. */
  async findCurrentDevice(userId: string, deviceId: string) {
    const [row] = await this.db.primary
      .select({ id: device.id, signPk: device.signPk })
      .from(device)
      .where(
        and(
          eq(device.id, deviceId),
          eq(device.userId, userId),
          isNull(device.revokedAt),
        ),
      );
    return row ?? null;
  }

  /**
   * Throws 409 when a device with this id is already registered, or a link guest has it: clients
   * would read that guest's edits as this device's (crypto.md §16), as guests are refused a
   * device's id. Locks the id for the rest of `tx`, so a guest can't take it before the device
   * row commits.
   */
  private async assertNewDevice(deviceId: string, tx: Db): Promise<void> {
    await lockActorId(tx, deviceId);

    // Another device
    const [existing] = await tx
      .select({ id: device.id })
      .from(device)
      .where(eq(device.id, deviceId));
    if (existing) {
      throw HttpError.conflict(
        "This device is already on the account. Sign in again on it instead.",
        "device_exists",
      );
    }

    // A link guest
    const [guest] = await tx
      .select({ id: linkGuest.id })
      .from(linkGuest)
      .where(eq(linkGuest.id, deviceId));
    if (guest) {
      throw HttpError.conflict(
        "That device id is taken. Set this device up again to get a new one.",
        "device_id_taken",
      );
    }
  }
}

// ---------- Helpers ---------- //

/** The database row for a certified device. */
function deviceRow(userId: string, input: CertifiedDeviceInput) {
  return {
    id: input.id,
    userId,
    name: input.name,
    platform: input.platform,
    signPk: input.signPk,
    encPk: input.encPk,
    certificate: input.certificate,
    certifiedAtMs: input.certifiedAtMs,
  };
}

/** The recovery wrap's version, 1 unless the client says 2. */
function recoveryVersion(version: number | undefined): number {
  if (version === undefined || version === 1) return 1;
  if (version === 2) return 2;
  throw HttpError.badRequest("Unknown recovery wrap version.");
}

/** Public keys are exactly 32 bytes. */
function assertKey(key: Uint8Array, what: string): void {
  if (key.byteLength !== 32)
    throw HttpError.badRequest(`The ${what} must be 32 bytes.`);
}

/** Sealed values have a sane size. */
export function assertWrapped(value: Uint8Array): void {
  if (value.byteLength < 16 || value.byteLength > MAX_WRAPPED_BYTES)
    throw HttpError.badRequest("A sealed key has the wrong size.");
}

/** Device names are short, printable text. */
function assertName(name: string): void {
  if (name.trim().length === 0 || name.length > 80)
    throw HttpError.badRequest("Device names need 1 to 80 characters.");
}
