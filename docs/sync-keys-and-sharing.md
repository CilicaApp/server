# Sync, keys and sharing

This is the end-to-end encrypted core of the server: the key directory and devices, passkey unlock, encrypted sync storage, shared notes and links, and the realtime socket. Everything here stores or relays bytes the server cannot open. What the server adds is bookkeeping (ids, counters, roles, sizes) and checking (signatures, envelope headers, membership), so that a stolen session on its own can't add a device, hand itself a key, or write into a space it doesn't belong to.

The formats themselves are defined in the app repository and are not repeated here:

- Encryption format: `../client/docs/sync/crypto.md` (cited below as "crypto.md §N").
- Client HTTP API, as clients call it: `../client/docs/sync/server-api.md`.
- The plan that shaped all of it: `../client/docs/proposals/server-plan.md` (§6 keys, §8 sync, §9 sharing and realtime).

Related server docs: [architecture.md](architecture.md) (services, request pipeline), [auth-and-accounts.md](auth-and-accounts.md) (sessions, Better Auth, account purge), [admin-and-management.md](admin-and-management.md) (the moderation UI and management operations that call `Moderation`), [web-pages.md](web-pages.md) (`/app`, `/shared`, `/unlock` pages), [testing.md](testing.md), [making-changes.md](making-changes.md).

## Trust boundary

Read this first. Every change in this area must keep it true.

**The server cannot see:**

- Note content of any kind: record bodies, CRDT document updates, snapshots, blob bytes, presence (cursors, selections). All arrive as envelopes (crypto.md §7) whose bodies are encrypted with space keys.
- Any private key: account signing and encryption keys, device keys, passkey PRF output and passkey keys, guest and link signing keys.
- Any symmetric secret: space keys, the recovery secret, link secrets (they live only in the URL fragment), relay secrets (also only in a URL fragment).
- What a sealed blob holds: recovery wraps, account bundles sealed to devices, passkeys or relays, space key grants, epoch chain links, link wraps.

**The server can see (metadata):**

- Accounts: id, name, email, verification state, organisations (for people search).
- Devices: id, name, platform, public keys, certificate, when created, last seen (updated at most once a minute), when removed, which session it is bound to.
- Spaces: id, kind (personal or shared), owner, epoch, whether a rotation is owed, members and their roles, open invites (email, role, expiry), who added whom.
- Every stored item's id, size, author device, change number and time. Document update counts and sequence numbers. Whether a record is a tombstone, whether a document was deleted.
- Each envelope's plaintext header: kind, space id, epoch, object id, author device id (crypto.md §7). The server reads it in `src/crypto/envelope.ts` to refuse mismatches.
- Storage used per space (`space_sync.bytes`).
- Links: id, space, role, when made and turned off, the guests that registered, their public keys.
- Realtime: which spaces and notes each socket follows, and the timing and size of presence frames.
- Client IP addresses, used as rate-limit keys for link sessions.

**No exceptions.** Shared notes are private: nothing in this area holds anything the server can open. A link's secret lives only in the link's fragment, which browsers never send, and there is no way to hand a link's key or a note to an admin (no reports, no reveal). Admins see the metadata above and can turn a link off, nothing more.

**What must never be logged, stored in plain form, or put in an audit entry or job payload:** envelopes, wraps (`wrap`, `wrapped`, `wrappedPrevious`, `sealed`, `sealedAccountKeys`, `sealedSecret`), link secrets, link session tokens, realtime tickets, invitees' emails, and the owner's member statements (`added`). Note that `Logger` redacts by field name (`src/logger.ts`, `SECRET_FIELDS`) and names like `wrap`, `wrapped` and `sealed` are **not** on that list: the protection is that nothing logs them. `test/passkeys-privacy.test.ts` and `test/sharing-privacy.test.ts` capture every log line at debug level and fail if a marker value appears.

## Shared building blocks

| File                       | What it holds                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/crypto/signatures.ts` | Ed25519 verification (`verifyEd25519`, never throws) and the exact byte layouts the server checks: `deviceCertificateMessage`, `spaceGrantMessage`, `deviceRebindMessage`, `verifyRotation`, `verifyPasskeyCertificate`, `verifyPasswordCertificate`, `credentialHash`, `verifyLinkCertificate`, `verifyGuestCertificate`, `linkSessionMessage`, `shareMemberMessage`. `ROLE` (viewer 1, editor 2, owner 3). |
| `src/crypto/envelope.ts`   | `readEnvelopeHeader` and `checkEnvelope`: parses the 54-byte plaintext header of a v1 envelope and says why it doesn't match the request. `KIND`: docUpdate 1, snapshot 2, record 3, presence 4. Minimum envelope length 158 bytes.                                                                                                                                                                          |
| `src/crypto/tickets.ts`    | `Tickets`: 60-second, single-use HMAC tickets for opening WebSockets, holding the account, device and session (none for a link session).                                                                                                                                                                                                                                                                     |
| `src/db/schema/keys.ts`    | Key directory, devices, recovery, password unlock, passkey unlock, relays, spaces, grants, epoch chain. Also the `bytes` (`bytea`) column type used everywhere here.                                                                                                                                                                                                                                         |
| `src/db/schema/sync.ts`    | `space_sync`, `sync_record`, `sync_doc`, `sync_doc_update`, `sync_blob`.                                                                                                                                                                                                                                                                                                                                     |
| `src/db/schema/sharing.ts` | `space_member`, `space_invite`, `share_link`, `share_link_certificate`, `link_guest`.                                                                                                                                                                                                                                                                                                                        |
| `src/keys/routes.ts`       | Key and device routes, plus helpers other route files reuse: `b64` (base64url zod field, max 8192 chars), `enc`, `parse`, and the `requireDevice` middleware.                                                                                                                                                                                                                                                |
| `src/sharing/actor.ts`     | `requireActor`: accepts a device of a signed-in account or a link session, and sets `actor` (`SyncActor`).                                                                                                                                                                                                                                                                                                   |

**Bytes on the wire.** JSON routes carry bytes as unpadded base64url (`b64`/`enc` in `src/keys/routes.ts`; `bytesAsText` in `src/sharing/routes.ts`). Sync routes use protobuf (`application/x-protobuf`).

**Who is asking.** Three levels of identity, used consistently:

1. A session (`requireSession`, `src/http/session.ts`): a signed-in account. Enough for key state, recovery, password and passkey unlock, relays and registering an unlocked device.
2. A device (`requireDevice`): the `X-Cilica-Device` header names a registered, not removed device of the account **bound to this very session** (`Keys.deviceForSession`). Required for anything that writes keys, rotates, manages sharing or syncs. A device with platform `web` also needs the web editor open to that person (`services.webEditor.require`), and its scope is kept as `webScope`: a browser with `shared` scope (no `webEditor` feature, notes shared with it) is refused the personal space everywhere with 403 `web_editor_shared_only` (sync, realtime, its chain and rotation, account rotation, remote tasks; [web-pages.md](web-pages.md#browsers-are-devices) lists each check).
3. A link session (`Authorization: Bearer cilica-link.…`): someone opening a shared link without an account. Accepted only by `requireActor` (sync, realtime ticket, link roster and chain).

## Keys and devices

### Purpose

The key directory publishes each account's public identity keys and the devices that hold the private halves. Clients pin these and verify everything against them. The server's role is to refuse anything not properly signed and to keep sealed keys it can't open. Service: `Keys` in `src/keys/keys.ts`, built by `Keys.create`, which derives the rebind-challenge HMAC key from the master key (`deriveKey(masterKey, "device-rebind-challenge")`).

### Data

| Table                                       | What matters                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account_key`                               | One row per account: `sign_pk`, `enc_pk` (32 bytes each), `generation` (0 at set-up, +1 per rotation), `rotation_pending`.                                                                                                                                                                                                                                                          |
| `account_rotation`                          | Primary key (`user_id`, `generation`). `statement` (212 bytes, signed by old and new keys) and `previous` (`sign_pk                                                                                                                                                                                                                                                                 |     | enc_pk` it moved from), so certificates from older generations can still be checked. |
| `account_key_handoff`                       | New account bundle sealed to one device after a rotation, keyed by (`device_id`, `generation`), until that device collects it.                                                                                                                                                                                                                                                      |
| `recovery_wrap`                             | Account keys under the recovery secret. `version` 1 (crypto.md §3) or 2 (§3 v2, the sealed bundle).                                                                                                                                                                                                                                                                                 |
| `key_start_over`                            | When the account last started over (`KeyReset`), kept after new keys are made. Reported as `startedOverAt`.                                                                                                                                                                                                                                                                         |
| `device`                                    | Public keys, `certificate`, `certified_at_ms` (signed into the certificate), `generation` of the signing key that certified it, `session_id` (unique), `last_seen_at`, `revoked_at`, and the removing device's statement (`removed_by`, `removed_at_ms`, `removal_signature`; null on rows removed before statements existed). Removed devices stay so old signatures still verify. |
| `password_unlock`                           | One row per account: the account bundle sealed to the key the person's password derives (see [Password unlock](#password-unlock)).                                                                                                                                                                                                                                                  |
| `space`, `space_grant`, `space_epoch_chain` | See [Spaces and epochs](#spaces-and-epochs).                                                                                                                                                                                                                                                                                                                                        |

### Flows

**First device (`POST /api/v1/keys`, session).** `Keys.initialize` checks, before writing anything: both account keys are 32 bytes, the recovery wrap has a sane size, the device certificate verifies under the new account signing key (`assertCertificate`, message from `deviceCertificateMessage`), and the personal space's epoch-0 owner grant is signed by that device (`assertGrant`). Then one transaction inserts `account_key` (with `onConflictDoNothing`; a second set-up is 409 `keys_exist`), `recovery_wrap`, the `device` bound to this session, the personal `space` and its `space_grant`, and an audit entry `keys.initialize`. A database index (`space_one_personal`) allows one personal space per owner.

**Adding a device: sign in, unlock, register.** A new computer or browser signs in like any other, then unlocks the account bundle itself, in this order of preference: with the password it just signed in with ([Password unlock](#password-unlock)), with a passkey ([Passkey unlock](#passkey-unlock)), or with the recovery key. Whichever opened it, the device certifies itself with the account signing key and registers with `POST /api/v1/devices/recovered` (below). No other device takes part; approving devices from another device was removed, with its `device_approval` table and routes. `GET /api/v1/devices/current` (device) answers `{ id }` when this session's device is registered and bound, so a client can tell whether it needs to register or rebind.

**Recovery and registering.** `GET /api/v1/keys/recovery` (session) returns the recovery wrap. The device opens it (or a password or passkey wrap) locally, certifies itself with the account key, and registers with `POST /api/v1/devices/recovered` (`Keys.registerRecovered`, audited `device.recover`; 409 `device_exists` for a device id already taken, and 409 `device_id_taken` for a link guest's id, since clients would read that guest's edits as the device's; the first device at `POST /api/v1/keys` is checked the same way). The check and the insert run in one transaction holding `lockActorId` (`src/db/locks.ts`, a Postgres advisory lock on the id), which registering a link guest takes too, so a device and a guest claiming one id at the same moment can't both get it. `PUT /api/v1/keys/recovery` (device) replaces the wrap after a new recovery key is made (`Keys.replaceRecovery`, audited `recovery.replace`).

**Starting over (`KeyReset`, `src/keys/reset.ts`).** For someone with no device, no unlocking passkey and no recovery key. Nobody can read their notes, this server included, so the only way on is to delete what is encrypted and let them make new keys. The account stays: email, password, sign-in passkeys, plan and organisations. The person does it from the browser page at `/start-over` (`START_OVER_PATH`), which the web editor's gate and the desktop app both link to.

- `GET /api/v1/keys/start-over` (session) returns `{ email, hasKeys, fresh, devices: [{ name, platform, lastSeenAt }], unlockingPasskeys }`, so the page can point to a device or passkey that still works before offering to start over. `fresh` is whether this session signed in within `FRESH_SIGN_IN_MS` (10 minutes; `signedInAt` is the session's `signed_in_at`, set by `requireSession`, so a desktop session handed over by an older browser sign-in isn't fresh).
- `POST /api/v1/keys/start-over` (session) takes `{ confirm }`, which must be `start over` (any case, trimmed; else 400 `confirm`). It refuses a session older than ten minutes (403 `sign_in_again`) and an account without keys (409 `no_keys`). Then `SpaceEraser.erase` (`src/sync/erase.ts`, shared with account deletion) deletes the spaces the person owns with their files, snapshots, records and note logs. In one transaction it deletes the person's devices, password unlock, space grants, passkey unlocks, relays, the recovery wrap, rotations and `account_key`, takes them out of other people's shared spaces with `Sharing.leaveAll` (memberships and grants go, and each space is marked `rotation_needed`, since their old devices may still hold its key), and audits `keys.start_over` with counts only. After the commit it closes every deleted device's sockets (`{ deviceId }` revocations) and `Sharing.afterLeavingAll` drops their topics in the spaces they left and tells each owner (`sharesChanged`) a new key is owed. It records the time in `key_start_over` (one row per account, kept after new keys are made), which the key directory reports as `startedOverAt`, so a device that pinned the old keys shows that the account started over instead of a key change (crypto.md §15, Starting over). It ends every other session through Better Auth, and emails the person (`EmailTemplates.notesCleared`) every time.
- There is no admin or management API path. An admin can delete an account, but can't clear someone's notes and leave them signed in.

**Signing in again on a registered device (rebind, crypto.md §12).** A new session isn't bound to the device, so `requireDevice` refuses it. The device calls `POST /api/v1/devices/:id/challenge`, which returns `issued_at(u64) || HMAC(issued_at, "<deviceId>:<sessionId>")` (40 bytes), signs `deviceRebindMessage(deviceId, challenge)` with its device key, and posts it to `POST /api/v1/devices/:id/rebind`. `Keys.rebind` checks the MAC, a 5-minute age, and the signature against the device's stored `sign_pk`, then moves `device.session_id` to the new session. A replay within the five minutes only repeats the same rebind.

**Removing a device (`DELETE /api/v1/devices/:id`, device, body `{ atMs, signature }`).** The acting device signs `deviceRemovalMessage(accountId, deviceId, signerDeviceId, atMs)` (crypto.md §21) with its device key; `Keys.revoke` checks it against the acting device's stored `sign_pk` (400 `removal_signature` otherwise), sets `revoked_at` and keeps the statement on the row, deletes the device's Better Auth session through `internalAdapter.deleteSession` (so cached copies end too) and audits `device.revoke`. The key directory lists the statement with each removed device as `removal: { deviceId, atMs, signature }` (or `null` for older rows). Clients believe a removal only on a statement that verifies, so a server can't make a device forget its keys, or stop the others trusting it, by listing it as removed or leaving it out. The client that removed it is expected to rotate the account keys next.

**Rotating the account keys (`POST /api/v1/keys/rotate`, device; crypto.md §15).** Done after a device or an unlocking passkey is removed. `Keys.rotateAccount` checks, before writing:

- The statement verifies under the current signing key **and** the new one (`verifyRotation`), names this account, and is for `generation + 1` (else 400 `bad_rotation`).
- There is a new certificate, under the new signing key, for every current device, and a sealed handoff for every current device except the acting one (else 400 `bad_rotation`).
- The passkeys that should keep unlocking are re-certified under the new key (`PasskeyUnlock.checkRotation`).
- While password unlock is on, `password: { certificate, wrap }` is required: the same password key, re-certified under the new signing key, with the new bundle sealed to it (`PasswordUnlock.checkRotation`; 400 `bad_rotation` otherwise).
- The personal space's next epoch grant is signed by the acting device, and that epoch is exactly the current one plus one.

Then one transaction: compare-and-set `account_key` on the old generation (409 `rotation_conflict` if another device won), clear `rotation_pending`, insert `account_rotation`, update every device's certificate and generation, replace `account_key_handoff` rows, upsert the recovery wrap as version 2 or **delete it** when the acting device couldn't make one (so a stale wrap can't unlock the old keys), apply passkey changes (`PasskeyUnlock.applyRotation`: unlisted passkeys stop unlocking) and the new password wrap (`PasswordUnlock.applyRotation`), move the personal space one epoch with its grant and chain link, set `rotation_needed` on **every shared space the account is a member of**, and audit `keys.rotate`. After commit the route calls `Sharing.afterAccountRotation`, which pings the owners of those spaces over realtime.

Other devices then fetch `GET /api/v1/keys/handoff` and, once stored, `DELETE /api/v1/keys/handoff/:generation` (`Keys.collectedHandoff` drops everything up to that generation).

**Reading the directory.** `GET /api/v1/keys` returns `keyDirectoryJson(Keys.status(...))`: the account's keys with every rotation statement, whether a recovery wrap exists and its version, whether the password unlocks (`passwordUnlock`), how many passkeys unlock, `rotationPending`, `startedOverAt` (when the account last started over, or null), current devices and removed devices (with certificates, so clients can verify what they wrote before removal). The task runner receives the same document with each job (see [gateways-and-tasks.md](gateways-and-tasks.md)).

### Spaces and epochs

A space is a set of content shared by the same people, with one symmetric key per epoch. Each account has one personal space; each shared note is its own shared space (see [Sharing](#sharing)).

- `space`: `kind`, `owner_id`, `epoch`, `rotation_needed`.
- `space_grant`: one member's copy of the space key at one epoch, sealed to their account key and signed by the granting device (crypto.md §4). Unique on (`space_id`, `user_id`, `epoch`). The server verifies the signature over `spaceGrantMessage` (space, epoch, member, role, granter device, SHA-256 of the wrap) with `Keys.assertGrant`.
- `space_epoch_chain`: the previous epoch's key encrypted under the next (crypto.md §5), so the newest key opens all history.

Routes (device): `GET /api/v1/spaces` (each space the person belongs to with its newest grant; a browser with `shared` scope doesn't get the personal space), `GET /api/v1/spaces/:id/chain` (403 `web_editor_shared_only` for the personal space from such a browser), and `POST /api/v1/spaces/:id/rotate`, which `Keys.rotate` only allows for **personal** spaces (shared spaces rotate through `/api/v1/shares/:space/rotate`; refused to such a browser). Every epoch move is a compare-and-set on `space.epoch = epoch - 1` (409 `epoch_conflict`), so two rotations can't race.

### What the server verifies vs only stores

| Verified                                                                                            | Stored as given (cannot open)                      |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Device certificates, under the account signing key of the right generation                          | Recovery wraps                                     |
| Space grants, signed by the named current device                                                    | Account bundles sealed to devices (handoffs)       |
| Rotation statements, under old and new signing keys                                                 | Grant `wrapped` values, epoch chain links          |
| Rebind signatures, under the device key                                                             | Passkey wraps, relay contents                      |
| Password and passkey certificates, link and guest certificates, link session signatures             | Password wraps, link wraps and sealed link secrets |
| Envelope headers (kind, space, object, author device, epoch not newer than current)                 | Envelope bodies and signatures                     |
| Member statements (`added`), signed by a current device of the owner for this space, email and role |                                                    |

The server does not verify envelope signatures; clients do. Sealed values are only size-checked: `assertWrapped` in `src/keys/keys.ts` accepts 16 to 4096 bytes.

## Password unlock

### Purpose

The password someone signs in with also unlocks their notes on a new computer or browser (crypto.md §20). Signing in with OPAQUE ([auth-and-accounts.md](auth-and-accounts.md#passwords-opaque)) gives the client a 64-byte export key the server never learns. The client derives an X25519 key pair from it (`HKDF-SHA256(export_key, salt = account id, info = "cilica/password-kem/v1")`), certifies the public half with the account signing key, and seals the account bundle to it. The server keeps the certificate and the wrap and can open neither. Service: `PasswordUnlock` in `src/keys/password-unlock.ts`.

### Data

`password_unlock`, primary key `user_id` (cascading from `user`): `public_key` (32 bytes), `certificate` (120 bytes: `account_id(16) || public_key(32) || created_at_ms(u64 BE) || sig(64)`, Ed25519 over `"cilica/password-cert/v1" || the first 56 bytes`, checked by `verifyPasswordCertificate`), `wrap` (an HPKE seal, info `"cilica/password/v1" || account_id`), `generation`, `created_at`, `last_used_at`.

### Flows

- **Turn on or replace** (`PUT /api/v1/keys/password`, session, `{ certificate, wrap }` → 204). A device that is unlocked and has just signed in with the password sends it. The certificate must verify under the **current** account signing key and name this account (400 `bad_certificate`); the account must have keys (409 `keys_missing`); the generation is locked `FOR UPDATE` and must not have moved (409 `rotation_conflict`). Replaces any earlier row; audited `password.unlock_set`.
- **Unlock** (`GET /api/v1/keys/password`, session) → `{ publicKey, certificate, wrap, generation }`, stamping `last_used_at`; or 404 `no_password_wrap` ("Unlock with a passkey or your recovery key; after that, your password will."). Clients verify the certificate against the pinned account keys before opening the wrap.
- **Remove an unverified one** (`DELETE /api/v1/keys/password`, device → 204): a device about to rotate that finds a certificate not signed by the account keys removes it rather than seal new keys to it. Deletes the row and marks the account for a rotation. Password unlock is always on; this isn't a setting.
- **Password changed or reset by email** (Better Auth's `/change-password` after-hook, `onPasswordReset`): the row is deleted **and** `rotation_pending` is set, because whoever knew the old password could have opened the bundle (after a change too: someone else may have known it, which is often why it changed, or a server that kept the old wrap could guess it offline). A device that's already unlocked puts a new wrap up the next time the person signs in on it with the new password. Removals are audited `password.unlock_remove` with the reason (`unverified`, `changed`, `reset`).
- **Rotation.** Required while on (see "Rotating the account keys"); the new wrap must name the same `public_key`.
- Starting over deletes it with the rest of the account's keys.

Trade-off: anyone who knows the password can unlock the notes, as with a passkey. The server itself, or anyone with its database and `CILICA_MASTER_KEY` (which seals the OPAQUE setup), can run OPAQUE against the stored record and test guesses offline against the wrap, one Argon2id (64 MiB, t=3, p=4) per guess and no attempt limit; a hit opens the account's keys. A copy of the database without the master key can't. The server also serves the pages where passwords are chosen, so a modified page could capture one. The defences are the password rules (`auth.passwordMinLength`, `auth.passwordBlockCommon`, checked on those pages) and the Argon2id cost; `auth.password` turns password sign-in and unlock off. Every account has a password and it always unlocks, the same trade most password-based end-to-end encrypted services make (client `docs/sync/crypto.md` §20).

## Passkey unlock

### Purpose

A passkey can unlock the account on a new computer or browser without the password or the recovery key (crypto.md §11). The passkeys themselves are Better Auth's (they also sign in). This feature adds, per passkey, a certificate signed by the account signing key and the account bundle sealed to the passkey's X25519 key. The PRF output that derives that key never leaves the browser. Service: `PasskeyUnlock` in `src/keys/passkeys.ts`.

### Data

`passkey_unlock`, primary key `passkey_id` (foreign key to Better Auth's `passkey`, cascading, so removing a passkey removes this too): `user_id`, `public_key`, `certificate` (152 bytes), `wrap` (48 to 1024 bytes; an HPKE seal of the 132-byte bundle is 180), `generation`, `last_used_at`.

### Flows

- **Allow a passkey to unlock** (`PUT /api/v1/keys/passkeys/:id`, session). `PasskeyUnlock.allow` requires the passkey to belong to the account and the account to have keys. The certificate must verify under the **current** account signing key, name this account, carry `SHA-256(credentialId)` of this passkey, and name a non-zero key (`assertCertificate`). Inside the transaction it locks `account_key` (`FOR UPDATE`) and refuses with 409 `rotation_conflict` if the generation moved since the check. Upserts the row; audits `passkey.unlock_add`.
- **Unlock** (`GET /api/v1/keys/passkeys/wrap?credentialId=…`, session). `PasskeyUnlock.wrapFor` returns the wrap and generation for that credential of this account and stamps `last_used_at`; 404 `no_passkey_wrap` otherwise.
- **List** (`GET /api/v1/keys/passkeys`): every passkey, with its unlock details or `null` for one that only signs in.
- **Remove** (`DELETE /api/v1/keys/passkeys/:id`, session). `PasskeyUnlock.remove` deletes the passkey; if it unlocked, sets `account_key.rotation_pending = true` (whoever held the passkey could open the bundle). Audits `passkey.remove`.
- **Removal through Better Auth's own endpoint.** The `hooks.before` middleware in `src/auth/auth.ts` catches `/passkey/delete-passkey`, resolves the session through the full Better Auth pipeline (so bearer tokens work) and calls `PasskeyUnlock.beforeRemoval`, which marks the account the same way before Better Auth deletes the row.
- **Rotation.** `PasskeyUnlock.checkRotation` requires each kept passkey to be named once, to unlock now, and to have a certificate under the new signing key. `applyRotation` deletes every other unlock row (including any added since the check) and updates the kept ones. Clients that send no `passkeys` field drop every one.

`rotation_pending` is cleared only by `Keys.rotateAccount`. It exists because a removal can happen where keys can't be rotated (the web editor); the next desktop device online carries out the rotation.

### Key relays

`KeyRelays` in `src/keys/relays.ts` (crypto.md §18) passes one sealed account bundle between the desktop app and a browser on the same computer, in two cases: a new computer unlocking with a passkey (the browser fills the relay for the app), and the app adding a passkey (the app fills it for the browser). The browser is opened at `/unlock#unlock=<relayId>.<secret>` or `#add=…` (`UNLOCK_PATH` in `src/web-editor/routes.ts`); the secret is in the fragment and never reaches the server.

- Table `key_relay`: `id`, `user_id`, `sealed` (`nonce || ciphertext`, 40 to 1024 bytes, or `null` until filled), `expires_at` (10 minutes, `RELAY_TTL_MS`).
- Routes (session): `POST /api/v1/keys/relays` (create, optionally filled), `PUT /api/v1/keys/relays/:id` (fill an empty one, a single conditional update so two fills can't both land; 409 `relay_filled` otherwise), `GET /api/v1/keys/relays/:id`, `DELETE /api/v1/keys/relays/:id` (the reader ends it right after reading). Every read and fill is scoped to the account that created it and to unexpired rows.
- Limit: 20 relays per account per 10 minutes (`keys:relay:<userId>` in the `Limiter`).
- Sweep: `KeyRelays.sweep` deletes expired rows, job `housekeeping.relays` every five minutes.

### Capability

The capabilities document lists `passkeyUnlock` whenever the web build is installed (`webEditor.files.available()`, registered in `src/services.ts`), independent of whether the web editor itself is turned on now: the `/unlock` page only hands keys to the app on the same computer. The build is installed the first time an admin turns the web editor on (or served from `CILICA_WEB_EDITOR_DIR`), and stays when it's turned off ([web-pages.md](web-pages.md#where-the-build-comes-from)).

## Sync

### Purpose

`Sync` in `src/sync/sync.ts` stores and serves encrypted sync data (plan §8): small records with compare-and-set writes, append-only CRDT document logs with snapshots, and blobs. It never opens any of it. Routes are protobuf, defined in `proto/cilica/sync/v1/sync.proto` (generated into `src/proto/cilica/sync/v1/sync_pb.ts` by `bun run proto`; the app keeps an identical copy at `crates/sync/proto/cilica/sync/v1/sync.proto`).

### Data

| Table             | What matters                                                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `space_sync`      | Per space: `change` (the counter every write takes numbers from) and `bytes` (ciphertext stored: records, update logs, snapshots, blobs). Kept apart from `space` so the hot counter row doesn't lock key changes. |
| `sync_record`     | Newest envelope per (`space_id`, `id`), with `change`, `tombstone`, `author_device`. Hash-partitioned by `space_id` into 16 partitions (`drizzle/0004_keys_and_sync.sql`), so no foreign keys.                     |
| `sync_doc`        | One note body: `seq` (last update number), `snapshot_seq`, inline `snapshot` or `snapshot_blob` key, `snapshot_bytes`, `log_bytes`, `change`, `deleted`.                                                           |
| `sync_doc_update` | Append-only log, primary key (`space_id`, `doc_id`, `seq`). Also partitioned by space, no foreign keys.                                                                                                            |
| `sync_blob`       | Blob ownership and size; `status` `pending` until confirmed, then `stored`. Bytes live in blob storage at `blobs/<space>/<blob>` (`blobKey`).                                                                      |

### Access

`Sync.access` decides every request:

- **Account device:** must have a grant at the space's **current** epoch. In a personal space the role is the grant's; in a shared space it's the `space_member` role (so someone removed loses access at once, before the key rotates). Anything short of the needed role is 404, so other people's spaces look like they don't exist.
- **Link session:** only the link's own space, with the link's role; writing also needs a guest key (`link.guest`).
- **A browser with `shared` scope** (`actor.webScope`): its own personal space is refused with 403 `web_editor_shared_only`, after the checks above, so every sync route and realtime frame on it is refused.

Writing (`push`, `startBlobUpload`) also needs the **space owner's** plan to include `sync` (`assertCanWrite`, 402 `sync_unavailable`). Reading never does, so a lapsed account can still download its data.

Every envelope's header must match the request (`assertEnvelope`, 400 `bad_envelope`): the right kind, this space, this record or note id, the actor's device id as author, and an epoch no newer than the space's current one (older epochs are accepted while devices flush).

### Flows

**Push (`POST /api/v1/sync/push`).** Up to 500 items (records plus document appends). One transaction first reserves one change number per item with an upsert on `space_sync` (this row lock orders pushes to a space), then:

- **Records:** compare-and-set. If the stored `change` (0 when absent) isn't the device's `baseChange`, the write is refused for that record only and the current version comes back for the device to merge (an absent record comes back as change 0, empty envelope, tombstone). The reserved number is skipped, not reused.
- **Documents:** the head row is upserted and its `seq` moved forward; updates get consecutive sequence numbers. The upsert's `where` refuses a note id that lives in another space (409 `doc_moved`), except a body its owner deleted in one of their own spaces, which may move into another of theirs (that is how a note moves into its shared space and back).
- `space_sync.bytes` is adjusted by the net change.

After commit, `SyncListener`s run (realtime fans out `spaceChanged` and `updates`). Limits: record envelope 256 KiB, one update 1 MiB, request body 80 MiB (413 `too_large`).

**Pull (`GET /api/v1/sync/spaces/:space/changes?since=&limit=`).** Records and document heads with `change > since`, oldest first, default 500, clamped to 1..1000 per kind. When either kind fills a page, both are cut at the lower of the two last change numbers and `more` is true, so the next pull from `cursor` misses nothing. Otherwise `cursor` is the space's counter.

**Document log (`GET /api/v1/sync/docs/:doc?after=`).** If the device is behind the snapshot, the snapshot (from the row or blob storage) comes first, then up to 1000 updates after it, with `more`.

**Compaction (`POST /api/v1/sync/docs/:doc/snapshot`, editor, not link sessions).** A snapshot covering updates up to `seq` (not beyond the server's `seq`, max 64 MiB). Ignored if not newer than the current snapshot. Snapshots over 256 KiB go to blob storage at `snapshots/<space>/<doc>/<seq>`, written before the row points at it. The swap is conditional on nobody having compacted further; covered updates are deleted and byte counts fixed. Whichever snapshot blob is no longer referenced is deleted afterwards.

**Deleting a note body (`DELETE /api/v1/sync/docs/:doc`, editor, not link sessions).** Takes a change number, deletes the log, clears the snapshot (and resets `snapshot_seq` to 0, so a revived note reads back from its new updates) and marks the head `deleted`, so other devices see it in their next pull.

**Blobs.** `POST /api/v1/sync/blobs` (editor, not link sessions, size 1 byte to 512 MiB, under quota) inserts a `pending` row and returns a ticket; asking again for the same pending blob gives a fresh ticket without reserving its size twice (the size must match what it reserved, else 409 `blob_changed`; a stored blob answers 409 `blob_exists`). The device uploads straight to the ticket URL, then calls `POST /api/v1/sync/blobs/:blob/complete`: the server reads the stored size, deletes the upload if it's larger than declared, otherwise marks it `stored` and counts the bytes (only the confirmation that flips it from `pending` counts them, so two at once don't count twice). `GET /api/v1/sync/blobs/:blob` returns a download ticket. `Sync.sweepPendingBlobs` removes uploads left pending for `PENDING_UPLOAD_MS`, 6 hours (job `housekeeping.blobs`, hourly at :17, so 6 to 7 hours), deleting their rows and bytes. Six hours carries the largest blob, 512 MiB, over a 200 kbit/s uplink; the app's recordings (16 kHz Opus, about 11 MB an hour) and images take minutes, and the app uploads one file at a time, asking for each ticket just before sending it. A device that retries after the sweep with the same blob id simply starts afresh (a new row and reservation). Because an upload still in flight could land after its row is gone, the sweep also queues `sync.checkBlob` for each removed upload, 6 hours on, which deletes bytes that have no row.

A stored blob is final. On disk, the upload endpoint refuses a second upload to a key that already holds one (409 `blob_exists`, also when two race). S3's pre-signed links can't refuse a replacement or cap the size, so with a store whose `guardsUploads` is false every ticket also queues `sync.checkBlob` for when the link has expired (15 minutes plus a minute's grace) and again 6 hours on (`PENDING_UPLOAD_MS`), since S3 checks a link only when a request starts and an upload started in time can finish later: `Sync.checkBlob` deletes the bytes of a pending upload larger than declared, and removes a stored blob whose size no longer matches what was confirmed (row, bytes and its count). A same-size replacement isn't caught there; it fails the reader's decryption like any tampered envelope.

**What S3 can't promise.** With S3, a confirmed blob is not immutable at once. Whoever holds its upload ticket (the editor who started the upload) can start replacing the bytes until the ticket expires, 15 minutes after it was issued, and a replacement started in time may finish later; readers after that get the replacement. A larger or smaller replacement is removed by the checks above (so the blob is lost, as if deleted), and its bytes stop counting; a same-size one stays and fails decryption. A replacement still uploading 6 hours after its ticket isn't caught. Nothing here lets anyone read a file, only spoil one they could already upload to. Making it final at once would need a server-side copy to a key no ticket names, which `Bun.s3` can't do; the disk store has no such window.

### Blob storage

`src/storage/blob-store.ts`, selected by `CILICA_STORAGE`:

- `s3` (`S3BlobStore`, `Bun.s3`, `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`): pre-signed PUT and GET URLs valid 15 minutes. Required for more than one node.
- `disk` (default, `DiskBlobStore`, `CILICA_STORAGE_DIR`, default `./data/blobs`): tickets point at `/blob-data/<key>?expires=&max=&signature=`, an HMAC over method, key, expiry and size limit with a key derived from the master key (`disk-blob-links`). `diskBlobRoutes` in `src/sync/routes.ts` serves them; uploads stream to a temporary file and are cut off past `max`; keys must match `^[a-z0-9/-]+$`.

The bytes are already ciphertext (crypto.md §8); keys are opaque paths.

### Quotas and usage

`Sync.storageUsed(ownerId)` sums `space_sync.bytes` over every space the person owns (shared spaces count against their owner). Only **new blobs** are refused past the plan's `quotas.storageBytes` (507 `storage_full`); text keeps syncing. The check in `startBlobUpload` counts the stored bytes plus the declared size of every upload still `pending` in the owner's spaces, so an upload holds its room from the ticket until it is confirmed or swept (6 to 7 hours, above). It runs under a per-owner advisory lock (`blob-room:<owner>`), so uploads started at once can't each see the same free room. Plans and entitlements are covered in [admin-and-management.md](admin-and-management.md).

### Conflicts as the server sees them

The server never merges content. Records are last-writer-wins under compare-and-set: a stale write gets the current version back and the device merges and retries. Note bodies are CRDTs, so appends never conflict; the server only orders them. Epoch moves, account rotations and passkey writes are compare-and-set on their counters and answer 409 (`epoch_conflict`, `rotation_conflict`) for the client to sync and retry.

## Sharing

### Purpose

`Sharing` in `src/sharing/sharing.ts` (plan §9): each shared note is its own space with members and roles, invites for people who can't take a key yet, at most one link, and key rotation whenever someone who held the key shouldn't get new content. Only the owner manages sharing; editors edit, viewers read. Owner is never granted directly, only transferred.

### Availability

- Server settings (`src/settings/catalog.ts`): `sharing.enabled` (`CILICA_SHARING`), `sharing.links` (`CILICA_SHARING_LINKS`; off closes every link at once, because `LinkAccess.active` checks it on every request), `sharing.collaboration` (`CILICA_COLLABORATION`, presence only), `sharing.inviteDays` (`CILICA_INVITE_DAYS`, default 14, 1..90).
- Owner's plan features: `sharing`; `linkSharing` (falls back to `sharing` when a plan predates it); `collaboration` (falls back to `sharing`). Checked by `assertOffered` (503 `sharing_unavailable` for the server, 402 `not_included` for the plan) when starting to share, adding people and creating a link. Members don't need a plan.
- Capabilities `sharing`, `linkSharing`, `collaboration` come from `Sharing.feature`, which reads the server settings only.
- `Sharing.hasSharedAccess` lets a free account with something shared open the web editor (`webEditor.allowGuests` in `src/services.ts`).

### Data

| Table                    | What matters                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `space_member`           | (`space_id`, `user_id`, `role`), `added_by`, and the owner's statement that added them (`added_device`, `added_at_ms`, `added_signature`; all null on rows from before statements, after a role change that brought a key instead of a statement, and after a rotation lowered the role). The server's ACL reads roles from here; clients check the same roles in signed grants. A member without a grant at the current epoch is waiting for the owner's device. |
| `space_invite`           | `email` (lowercased), `role`, `invited_by`, `expires_at`, `accepted_by`/`accepted_at`, `cancelled_at`, and the owner's statement (same three columns as `space_member`, carried over to the membership the invite becomes). One open invite per (space, email). Carries no key.                                                                                                                                                                                   |
| `share_link`             | `role`, link `sign_pk`, owner's `certificate`, `wrap` (space key wrapped by the link secret) with `wrap_epoch`, `sealed_secret` (the link secret sealed under the space key, for members) with `secret_epoch`, `disabled_at`, `disabled_reason` (`owner` or `moderation`). At most one link on per space (`share_link_one_on`).                                                                                                                                   |
| `share_link_certificate` | Every certificate a link has had, so guests' earlier writes still verify after a role change.                                                                                                                                                                                                                                                                                                                                                                     |
| `link_guest`             | A guest editing through a link: `sign_pk` and a certificate signed by the link's key (crypto.md §16). Its id is the author id in their envelopes.                                                                                                                                                                                                                                                                                                                 |

### Flows

Routes are under `/api/v1/shares` and all need a device (`shareRoutes` in `src/sharing/routes.ts`).

- **Start sharing (`POST /`).** `Sharing.create`: plan and server check, 60 per hour per account, the epoch-0 owner grant must be signed by this device. Creates the shared space, owner membership and grant; audits `share.create`; webhook `share.created`. The device then pushes the note into the new space (the doc moves in, see Push above).
- **What's shared with me (`GET /`).** `Sharing.list` first turns invites to the person's verified email into memberships (once they have keys), then lists shared spaces with `hasKey` and `rotationNeeded` (only shown to the owner), plus invites still waiting on them.
- **Roster (`GET /:space`).** `Sharing.roster`: everyone who is or was in the space with their public keys, rotations and certified devices (removed ones flagged, with the removing device's signed statement as `removal: { deviceId, atMs, signature }` or `null`, as in the key directory; clients act on a removal only when it verifies, crypto.md §21), every grant at every epoch, the link and every certificate any link has had, and guests. Emails and invites only go to the owner. Clients need all of it to check who may write (crypto.md §17).
- **Owed work (`GET /pending`).** For the owner's devices: members with keys but no grant at the current epoch, and spaces with `rotation_needed`. Each waiting member comes with `email` (their verified account email) and `added`, the owner's statement that added them (`{ deviceId, atMs, signature }`, or `null` for rows from before statements and for someone who held the key and only needs it again). See [Member statements](#member-statements).
- **Add a person (`POST /:space/people`, owner).** Takes `{ email, role, invite?, added }`; `added` is the owner's signed statement (400 `statement_required` without it, 400 `bad_statement` when it doesn't verify), checked before the rate limits and kept on whatever row is created. Rate-limited (30 per hour, 200 per day per owner) because it reveals whether an email has an account. Refuses your own email and more than 100 members (counted again inside the insert's transaction with the `space` row locked, so people added at once can't pass the limit). A verified account with keys becomes a member at once and the response carries their keys for the owner's device to wrap. Otherwise, if no account exists, nothing is created unless `invite: true` and the sign-up policy would let them sign up (`SignupPolicy.allows`; else 403 `signup_closed`); the answer says `noAccount` with `canSignUp`. An account still setting up, or an allowed invite, gets a `space_invite` (max 50 open per space, counted with the `space` row locked) and an email that says only that a note was shared, linking to `/app`. A share never gets round the sign-up policy.
- **Grant the key (`POST /:space/people/:user/grant`, owner).** `Sharing.grant`: at the current epoch, for an existing member, with their exact role, signed by this device. Upserts the grant.
- **Change role (`PUT /:space/people/:user`, owner).** Body `{ userId, role, epoch?, wrapped?, signature?, added? }`. What it must bring depends on whether the person holds the key at the current epoch, decided with their membership row locked:
  - **Holds it:** the same or a higher role only, with a grant for it (`epoch`, `wrapped`, `signature`, all three or none; else 400 `grant_required`). `added` is optional; without it the old statement is cleared when the role changes, since it names the old role. A lower role is refused with 400 `lower_with_new_key`: grants are one row per (space, person, epoch), so a viewer grant at the current epoch would replace the editor grant everything they wrote at that epoch verifies under. Lowering a key holder goes through a rotation instead (next item but one).
  - **Still waiting for it:** a fresh `added` for the new role and no grant (400 `statement_required`, 400 `waiting_for_key` if a grant is sent). The statement replaces the old one; the key then comes through `pending` and the grant route like any waiting member's.

  `Sharing.setRole` checks the epoch, the grant's and the statement's signatures first, then updates the role and statement, stores the grant and audits `share.role` in one transaction.

- **Remove or leave (`DELETE /:space/people/:user`).** Owner removes anyone; anyone else may remove themselves; the owner can't leave (400 `owner_leaving`). Deletes the membership and their grant at the current epoch, sets `rotation_needed`, audits, revokes their live subscriptions and pings both sides.
- **Cancel an invite (`DELETE /:space/invites/:invite`, owner).** `Sharing.sweepInvites` closes expired ones (job `housekeeping.invites`, hourly at :29). Invites are claimed into memberships lazily, in `list` (for the invitee) and `pending` (for the owner). A note that already has 100 members is skipped and its invite stays open.
- **Rotate (`POST /:space/rotate`, owner) and transfer (`POST /:space/owner`, owner).** `Sharing.rotateAs`: epoch must be current plus one; one grant per member, each with their role (for a transfer the new owner becomes owner and the old owner editor), owner included, all signed by this device. In a plain rotation (not a transfer) a grant may carry a **lower** role than the member's (viewer for an editor, never the owner): that lowers them with the new key, in the same transaction, updating `space_member.role` (compare-and-set on the role read before; 409 `role_conflict` if it changed meanwhile) and clearing their statement, and the audit entry lists who was lowered. Their grants at earlier epochs are untouched, so what they wrote before still verifies. A higher role, or role 3 for anyone but the owner, is refused (400 `bad_grant`); ownership moves only through `/owner`; if a link is on, its re-wrapped key and re-sealed secret are required (400 `link_key_missing`). One transaction moves the epoch (compare-and-set), clears `rotation_needed`, sets the new owner, inserts grants and the chain link, updates the link. A transfer requires the new owner's plan to include `sharing`.
- **Stop sharing (`DELETE /:space`, owner).** `Sharing.deleteSpace` deletes `sync_record` and `sync_doc_update` rows by hand (partitioned, no cascade), then the space (everything else cascades), audits `share.stop`, deletes blob and snapshot bytes, revokes realtime for the space and its links, pings members, webhook `share.deleted`. The owner's device moves the note back into its personal space first.

### Member statements

Without them a dishonest server could list an account it controls in `GET /pending`, and the owner's devices would wrap the key for it. So the owner's device signs a statement whenever it adds someone, the server keeps it, and the owner's devices only wrap the key for a waiting person whose statement verifies (the client side is in the app's crypto.md and server-api.md).

- **Message** (`shareMemberMessage` in `src/crypto/signatures.ts`), Ed25519 by the adding device's signing key: `"cilica/share-member/v1" || space_id(16) || SHA-256(email trimmed and lowercased, UTF-8)(32) || role(u8: 1 viewer, 2 editor) || signer_device_id(16) || signed_at_ms(u64 BE)`.
- **Wire:** `added: { deviceId, atMs, signature }`, the signature base64url (64 bytes).
- **Checked** by `Sharing.assertAdded` against the signing key of a current (not removed) device of the requesting owner (`Keys.findCurrentDevice`), over the email as received after trimming and lowercasing, the body's role and the path's space. `atMs` isn't checked against the clock; it's only part of what's signed.
- **Kept** in `space_member` or `space_invite` (`added_device`, `added_at_ms`, `added_signature`), carried from an invite to the membership it becomes (`Sharing.accept`), replaced when an invite is sent again or a waiting person's role changes, and never logged or audited.
- After an ownership transfer, statements signed by the previous owner's devices stay as they were; clients decide whether to honour them.

**When `rotation_needed` is set:** a member left or was removed, a link was turned off or revoked, or a member's account keys rotated (`Keys.rotateAccount`). It's cleared by the next shared rotation.

### Organisation search and its limits

`GET /api/v1/shares/people?q=` (`Sharing.searchPeople`) suggests people to share with, matched as a substring of name or email, but only among members of an organisation the caller belongs to, with a verified email, keys set up, not banned, never the caller. At most 10 results. Query 2 to 100 characters. Its own rate limits (60 per minute, 2000 per day per account) so typing doesn't eat into the add-by-email limit. It cannot list anyone outside those organisations.

### Link sharing

"Anyone with the link" (crypto.md §6, §16). The link's URL is `/shared/<linkId>#<secret>`; the secret stays in the fragment and is never sent. From it the browser derives the space key unwrap key and the link's signing key (salted with the space id).

- **Create (`POST /api/v1/shares/:space/link`, owner).** Needs `linkSharing`. The link certificate must be signed by this device and name this space, link id, role and device (`checkLinkCertificate`, `verifyLinkCertificate`). Stores the link, its first certificate, the wrap and sealed secret at the current epoch. Webhook `link.created`.
- **Change role (`PUT .../link`).** New certificate for the same link signing key.
- **Turn off (`DELETE .../link`)** or moderation revoke: `Sharing.disableLink` sets `disabled_at` and reason, marks the space for rotation, ends every live session through the link, webhooks `link.disabled` or `link.revoked`.

**Opening a link without an account** (`LinkAccess` in `src/sharing/links.ts`, routes `linkRoutes` at `/api/v1/links`):

1. `GET /:link` returns whether it's on, its space id (the derivation salt), role and owner's name.
2. `POST /:link/challenge` returns `issued_at || HMAC` (40 bytes, valid 5 minutes).
3. `POST /:link/session` with the challenge signed by the link's key (`linkSessionMessage`), and for an editing link optionally a guest id, key and certificate signed by the link key. The server verifies, registers the guest (50 new guests per link per hour; a guest id is bound to its link and key, and is never a device's id, since clients would read such a guest as that device; either is 409 `guest_exists`; the device check and the insert hold `lockActorId` on the id, as device registration does), and returns a session token (`cilica-link.<base64url body>.<hmac>`, 12 hours), the role, the actor id (guest id, or a random id for a viewer) and the link's wrap. 60 sessions per IP per 10 minutes.
4. With the token: `GET /:link/roster`, `GET /:link/chain`, all of `/api/v1/sync`, and a realtime ticket. Every request re-checks the link is on and links are offered (`requireActor` calls `LinkAccess.active`). Viewers can read; only guests with a key can write (a view link has no guests, so it never writes, over HTTP or the socket); link sessions can't compact, delete notes or upload blobs.

### Moderation

`Moderation` in `src/sharing/moderation.ts` (plan §13). Shared notes are private, so there are no reports and no way to open a note from the admin side: admins see metadata only (`overview`, `spaces`, `links`) and can turn a link off with `revokeLink` (through `Sharing.disableLink` with reason `moderation`, so everyone using the link loses access while the owner and members keep the note). The dashboard and management operations that call these are in [admin-and-management.md](admin-and-management.md) (`src/manage/operations/sharing.ts`).

## Realtime

### Purpose

`Realtime` in `src/realtime/realtime.ts` (plan §9): one WebSocket per device or link session, carrying committed updates, change notices, presence and account notices as they happen. Devices can also append updates over the socket. Postgres stays the source of truth; a lost message only means the device catches up on its next pull.

### Opening a connection

1. `POST /api/v1/realtime/ticket` (`realtimeRoutes`, `requireActor`): returns a `Tickets` ticket valid 60 seconds and for one connection, HMAC'd with a key derived for `realtime-tickets`. Its holder (`Holder` in `realtime.ts`) is `link:<linkId>:<guest 0|1>` for a link session, and for a device `app:<userId>` or, for a browser, `web:<userId>`. A device's ticket also carries the session it asked with (`TicketHolder.sessionId`), so its socket lasts only as long as that session.
2. Open `GET /api/v1/realtime?ticket=…` as a WebSocket. `SocketRouter` in `src/http/sockets.ts` picks realtime or the transcription relay by path; `Realtime.upgrade` redeems the ticket (401 if forged, expired or already used: `Tickets.redeem` records it in the shared `Limiter` under `ticket:<purpose>:<mac>` for its minute) and stores the connection's identity in `ws.data`. Tickets exist because browsers can't set headers on WebSockets.

On open, an account socket joins its `user:<id>` topic automatically. Every frame from a device's socket first checks the device is still signed in with that session (`Keys.stillSignedIn`: the device isn't removed and is still bound to the session, the session exists and hasn't expired, the account isn't suspended), and closes the socket with 4403 when it isn't. That catches a session that ended without a control message reaching this node (an expiry, a lost Valkey message). A browser's socket is marked as a browser's (`Connection.browser`), and every frame from it is also held to `webEditor.require()` as it is then: refused while the web editor isn't open to the person, and kept out of the personal space for `shared` scope.

### Protocol

Binary protobuf frames only (`ClientFrame`, `ServerFrame` in `proto/cilica/sync/v1/sync.proto`), each client frame with a `ref` the server echoes in its `ack` or `error`.

| Client frame                     | What the server does                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscribe { spaceIds, docIds }` | Checks read access to every item first (so a refusal never leaves a partial subscription), then joins `space:<id>` and `doc:<id>` topics. At most 2000 topics per connection.                                                                                                                                                                                                                                                                                                       |
| `unsubscribe`                    | Leaves those topics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `append { docId, envelopes }`    | `Sync.push` with the same checks as HTTP; the space comes from the first envelope's header. Acks with the sequence numbers.                                                                                                                                                                                                                                                                                                                                                         |
| `presence { docId, envelope }`   | Must already follow the note; envelope up to 16 KiB, kind presence, for this note, by this device, in the note's space. Link sessions are refused unless they have a guest key and the link still lets people edit (a guest of a link lowered to view no longer shows), as for writing. Needs `collaborationAllowed` (server setting on, and for shared spaces the owner's `collaboration` feature; 403 `collaboration_unavailable`). Published to the doc topic; **never stored**. |
| `ping`                           | `pong`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Server frames: `spaceChanged`, `updates`, `presence`, `ack`, `error` (`code` and a message written for people), `sharesChanged`, `entitlementsChanged`, `goingAway` (on drain, with a random `retryAfterMs` up to 5 seconds, then close 1001).

Limits: 50 frames per second token bucket, 2 MiB max frame, 8 MiB backpressure (then close), 120-second idle timeout with pings. Errors that aren't `HttpError`s are logged as `realtime frame failed` and reported generically.

### Fan-out across nodes

`Hub` in `src/realtime/hub.ts`:

- `LocalHub` (no `VALKEY_URL`): publishes straight to Bun's topic pub/sub on this node.
- `ValkeyHub` (`VALKEY_URL` set): publishes to Valkey channel `cilica:rt:<topic>` (base64, since channels carry strings); a node subscribes to a channel only while it has local subscribers (reference counts in `retain`/`release`) and re-publishes what arrives to its own sockets. Control messages (revocations) go on `cilica:rt-control` to every node. Publish failures are logged as warnings and dropped.

### Revocation

`Realtime.revoke(Revocation)` sends a control message every node applies to its own sockets (`applyRevocation`):

- `{ linkId }`: closes every socket of that link session with code 4403.
- `{ deviceId }`: closes every account socket of that device with code 4403. `DELETE /api/v1/devices/:id` sends it after `Keys.revoke`, and starting over for every device it deletes.
- `{ sessionId }`: closes every socket opened with that session with code 4403. Better Auth's `databaseHooks.session.delete.after` sends it (through `AuthDependencies.onSessionEnded`, wired straight to the hub in `src/services.ts`) for every session that ends, however it ends: signing out, revoking sessions, a password reset or change that ends other sessions, suspension, signing out everywhere, a role change, deleting an account, removing a device, starting over.
- `{ spaceId, userId }`: drops that member's space and note topics in the space.
- `{ spaceId }`: drops everyone's topics in the space and closes link sockets in it.

Sockets also re-check their access on every frame (`Realtime.actor`): a device's session as above, a link session's link. `sharesChanged(userId)` and `entitlementsChanged(userId)` publish notices to the person's user topic; sharing calls `sharesChanged` after nearly every membership change, and plan changes call `entitlementsChanged` (`src/services.ts`).

## Settings and env vars

| Name                                                                                               | Effect here                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CILICA_MASTER_KEY`                                                                                | Derives the rebind challenge, link session, realtime ticket and disk blob link keys, and the `SecretBox`. Rotating it invalidates outstanding challenges, tickets and link sessions. |
| `CILICA_STORAGE`, `CILICA_STORAGE_DIR`, `S3_*`                                                     | Blob storage (see above).                                                                                                                                                            |
| `VALKEY_URL`                                                                                       | Cross-node realtime and shared rate limits (relays, links, sharing).                                                                                                                 |
| `CILICA_SHARING`, `CILICA_SHARING_LINKS`, `CILICA_COLLABORATION`, `CILICA_INVITE_DAYS`             | Sharing settings (also editable in the dashboard).                                                                                                                                   |
| Plan features `sync`, `sharing`, `linkSharing`, `collaboration`, `webEditor`; quota `storageBytes` | Writing, sharing, links, presence, browsers as devices, blob quota.                                                                                                                  |

## Tests

All run against a real Postgres (`test/harness.ts`, `TEST_DATABASE_URL`, default `postgres://localhost/cilica_test`). Client-side signing and sealing helpers live in `test/support/client-keys.ts` (`certifiedDevice`, `grant`, `envelope`, `rotationStatement`, `linkCertificate`, `guestCertificate`, `passkeyCertificate`).

| File                            | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/keys.test.ts`             | First device set-up and refusal of bad certificates, device-only endpoints needing the device's own session, adding a device by unlocking and registering (and `/devices/current`), recovery, personal space rotation and grant signatures, rebind, replacing recovery.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `test/passwords.test.ts`        | Password unlock: certificates checked, rotation must carry it, reset and change remove it and mark a rotation, a device removing one it can't verify.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `test/passkeys.test.ts`         | Allowing a passkey (certificate checks, wrong account/passkey/key, wrap size), unlocking, removal marking `rotation_pending` (both routes), rotation keeping and dropping passkeys, relays (fill once, scoping, expiry and sweep, rate limit).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `test/start-over.test.ts`       | Starting over: what could still unlock, a recent sign-in and the phrase required, keys, devices and notes deleted with other sessions ended and an email; leaving shared spaces (owed a new key, sockets closed), and account deletion owing a new key in the shared spaces the person was in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `test/passkeys-privacy.test.ts` | Passkey wraps and relayed keys never reach a log line or the audit log.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `test/sync.test.ts`             | Compare-and-set records, envelope header checks, invisibility of other spaces, document appends and compaction, large snapshots in blob storage, deletion, blob upload/confirm/download, oversize and tampered links, plan without sync, storage quota.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `test/sharing.test.ts`          | Shared spaces, roles, member statements (exact bytes, required, refused unless the owner's current device signed this space, email and role, kept through invites, replaced on a waiting person's role change, cleared when a role change brings a key), raising by `PUT` and lowering only by rotation (the earlier epoch's editor grant stays; a rotation never raises), viewers and people who left refused every write (records, note updates, snapshots, deleting, files, live appends), removal and rotation, invites and expiry, sign-up policy, rate limits, organisation search, links and guests (a link can't be reported, a guest of a link lowered to view can't show presence), account rotation marking shared spaces, moderation and management operations, moving a note between spaces. |
| `test/sharing-privacy.test.ts`  | Sealed keys, link session tokens and invitees' emails never reach a log line; member statements never reach a log line or the audit log.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `test/realtime.test.ts`         | Forged tickets, updates and presence fan-out (single node), refusing subscriptions without access, sockets closing when their device is removed, their session signs out or the account is suspended, and on the next frame when the session ended unseen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

There is no test of `ValkeyHub`.

## Making changes

- **Adding or changing a signed structure.** Match crypto.md byte for byte: add the message builder or parser to `src/crypto/signatures.ts` with its domain label (`cilica/<thing>/v1`), add the client-side signer to `test/support/client-keys.ts`, and check it in the service before any write. Change crypto.md in the app repository first; a new version gets a new label, never a reinterpretation of an old one.
- **Adding a route that takes keys or ciphertext.** Decide the identity level (session, device, actor) deliberately: anything that writes keys or content needs `requireDevice` or `requireActor`. Parse bytes with `b64` (JSON) or protobuf, size-check sealed values (`assertWrapped` or a specific range), and verify every signature you can before the transaction. Don't log the body or put it in an audit entry; audit entries here hold ids, roles, counts and generations only.
- **Anything that moves an epoch or generation** must be a compare-and-set on the old value inside the transaction and answer 409 with a code the client knows (`epoch_conflict`, `rotation_conflict`). Add new per-account key material to `Keys.rotateAccount` in the same transaction, or it will keep pointing at old keys after a rotation (as the recovery wrap and passkeys are handled).
- **Taking access away.** Do the database change, then `realtime.revoke(...)` for live sockets and `realtime.sharesChanged(...)` for affected people, and set `space.rotation_needed` if someone may still hold the current key.
- **Sync schema changes.** `sync_record` and `sync_doc_update` are partitioned and have no foreign keys: anything that deletes a space must delete their rows by hand (`Sharing.deleteSpace`, and account purge in `src/account/purge.ts`), and must delete blob and snapshot bytes from storage after the commit. Keep `space_sync.bytes` correct in every write path. Generate migrations as `docs/making-changes.md` describes; they must be safe online.
- **Protocol changes.** Edit `proto/cilica/sync/v1/sync.proto`, run `bun run proto`, and keep the app's copy (`crates/sync/proto/…`) identical. Only add fields: the server accepts the current and previous client protocol. `buf.yaml` configures `WIRE_JSON` breaking-change rules, but `bun run proto` only runs `buf lint` and `buf generate`, so run `buf breaking` yourself.
- **Realtime.** Anything that must reach other nodes goes through `Hub` (both implementations). Check access when subscribing and again where it matters per frame; refusals are `HttpError`s so the device gets a readable `error` frame.
- **Tests.** Every change gets a test against real Postgres, and anything that handles a new secret or sealed value gets a marker check in the matching `*-privacy.test.ts`.
