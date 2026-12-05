import { and, eq, ne } from "drizzle-orm";
import type { AuditLog } from "../audit/audit-log.ts";
import type { Auth } from "../auth/auth.ts";
import type { Database } from "../db/database.ts";
import {
  accountKey,
  accountRotation,
  device,
  keyRelay,
  keyStartOver,
  passkeyUnlock,
  passwordUnlock,
  recoveryWrap,
  session,
  space,
  spaceGrant,
  user,
} from "../db/schema/index.ts";
import type { EmailOutbox } from "../email/outbox.ts";
import type { EmailTemplates } from "../email/templates.ts";
import { HttpError } from "../http/errors.ts";
import type { Realtime } from "../realtime/realtime.ts";
import type { LeftSpace, Sharing } from "../sharing/sharing.ts";
import type { SpaceEraser } from "../sync/erase.ts";
import type { Keys } from "./keys.ts";
import type { PasskeyUnlock } from "./passkeys.ts";

/** How recently someone must have signed in to start over. */
export const FRESH_SIGN_IN_MS = 10 * 60_000;

/** What the person types to confirm. Checked here too, so a stray request can't wipe an account. */
export const START_OVER_PHRASE = "start over";

/** Where an account stands before starting over: what could still unlock it, and whether it's safe to go on. */
export interface StartOverCheck {
  /** Whether the account has keys at all. Without them there's nothing to start over. */
  hasKeys: boolean;
  /** Whether this session signed in recently enough to start over. */
  fresh: boolean;
  /** Devices that still hold the keys, newest first: any of them can approve a new one instead. */
  devices: { name: string; platform: string; lastSeenAt: Date }[];
  /** Passkeys that can unlock the account. */
  unlockingPasskeys: number;
}

/**
 * Starting over (plan §5): for someone who has lost every device, passkey and recovery key. Their
 * notes can't be read by anyone, this server included, so the only way forward is to delete what
 * is encrypted and let them make new keys. The account itself stays: email, password, sign-in
 * passkeys, plan and organisations.
 *
 * Only the person can do this, from a session that signed in within the last few minutes, and it
 * always emails them. There is no admin or management API path: an admin can delete an account,
 * but can't clear someone's notes and leave them signed in.
 */
export class KeyReset {
  constructor(
    private readonly db: Database,
    private readonly auth: Auth,
    private readonly keys: Keys,
    private readonly passkeys: PasskeyUnlock,
    private readonly spaces: SpaceEraser,
    private readonly sharing: Pick<Sharing, "leaveAll" | "afterLeavingAll">,
    private readonly realtime: Pick<Realtime, "revoke">,
    private readonly audit: AuditLog,
    private readonly outbox: EmailOutbox,
    private readonly templates: EmailTemplates,
    private readonly publicUrl: URL,
  ) {}

  /** Where the account stands, for the page that asks whether to start over. */
  async check(userId: string, signedInAt: Date): Promise<StartOverCheck> {
    const [keys] = await this.db.primary
      .select({ userId: accountKey.userId })
      .from(accountKey)
      .where(eq(accountKey.userId, userId));
    const devices = await this.keys.devices(userId);
    return {
      hasKeys: keys !== undefined,
      fresh: isFresh(signedInAt),
      devices: devices.map((row) => ({
        name: row.name,
        platform: row.platform,
        lastSeenAt: row.lastSeenAt,
      })),
      unlockingPasskeys: await this.passkeys.count(userId),
    };
  }

  /**
   * Deletes everything encrypted with the account's keys, and the keys: spaces it owns with their
   * notes and files, its memberships of other people's spaces (each marked for a new key, since
   * its old devices may still hold it), devices, the recovery wrap, the passkey and password
   * unlocks, and relays. Ends every other session and closes every device's sockets, since those
   * devices are gone. The next device to sign in sets up encryption afresh.
   */
  async startOver(
    userId: string,
    sessionId: string,
    signedInAt: Date,
    phrase: string,
  ): Promise<void> {
    // Checks first: a recent sign-in, the phrase, and keys to start over from
    if (!isFresh(signedInAt))
      throw new HttpError(
        403,
        "sign_in_again",
        "For your security, sign in again to start over.",
      );
    if (phrase.trim().toLowerCase() !== START_OVER_PHRASE)
      throw HttpError.badRequest(
        `Type "${START_OVER_PHRASE}" to confirm.`,
        "confirm",
      );
    const [owner] = await this.db.primary
      .select({ email: user.email, keys: accountKey.userId })
      .from(user)
      .leftJoin(accountKey, eq(accountKey.userId, user.id))
      .where(eq(user.id, userId));
    if (!owner) throw HttpError.notFound("There's no account with that id.");
    if (!owner.keys)
      throw HttpError.conflict(
        "Encryption isn't set up on this account, so there's nothing to start over.",
        "no_keys",
      );

    // Files and notes in the spaces they own (blob storage can't join the transaction)
    const owned = (
      await this.db.primary
        .select({ id: space.id })
        .from(space)
        .where(eq(space.ownerId, userId))
    ).map((row) => row.id);
    await this.spaces.erase(owned);

    // Keys, devices and memberships together, with the audit entry
    let devices: { id: string }[] = [];
    let left: LeftSpace[] = [];
    await this.db.primary.transaction(async (tx) => {
      devices = await tx
        .delete(device)
        .where(eq(device.userId, userId))
        .returning({ id: device.id });
      left = await this.sharing.leaveAll(userId, tx);
      await tx.delete(spaceGrant).where(eq(spaceGrant.userId, userId));
      await tx.delete(passkeyUnlock).where(eq(passkeyUnlock.userId, userId));
      await tx.delete(passwordUnlock).where(eq(passwordUnlock.userId, userId));
      await tx.delete(keyRelay).where(eq(keyRelay.userId, userId));
      await tx.delete(recoveryWrap).where(eq(recoveryWrap.userId, userId));
      await tx
        .delete(accountRotation)
        .where(eq(accountRotation.userId, userId));
      await tx.delete(accountKey).where(eq(accountKey.userId, userId));

      // Remember it, so devices that pinned the old keys know why they're gone
      const at = new Date();
      await tx
        .insert(keyStartOver)
        .values({ userId, at })
        .onConflictDoUpdate({ target: keyStartOver.userId, set: { at } });
      await this.audit.record(
        { type: "user", id: userId },
        {
          action: "keys.start_over",
          targetType: "user",
          targetId: userId,
          after: {
            spaces: owned.length,
            devices: devices.length,
            memberships: left.length,
          },
        },
        tx,
      );
    });

    // Their devices' sockets close, and the owners of what they left owe it a new key
    for (const { id } of devices) await this.realtime.revoke({ deviceId: id });
    await this.sharing.afterLeavingAll(userId, left);

    // Sign out everywhere else through Better Auth, so cached copies end too
    const others = await this.db.primary
      .select({ token: session.token })
      .from(session)
      .where(and(eq(session.userId, userId), ne(session.id, sessionId)));
    const ctx = await this.auth.$context;
    for (const other of others)
      await ctx.internalAdapter.deleteSession(other.token);

    // Tell them, in case it wasn't them
    await this.outbox.send(
      await this.templates.notesCleared(
        owner.email,
        new URL("/forgot-password", this.publicUrl).toString(),
      ),
    );
  }
}

/** Whether a session that signed in at `signedInAt` is recent enough to start over. */
function isFresh(signedInAt: Date): boolean {
  return Date.now() - signedInAt.getTime() <= FRESH_SIGN_IN_MS;
}
