/**
 * Server-side checks of the signatures defined in the Cilica encryption format
 * (`Cilica/docs/sync/crypto.md`). The server can't decrypt anything, but it can refuse device
 * certificates and key grants that aren't properly signed, so a stolen session alone can't add a
 * device or hand a space key to someone. Clients verify the same signatures themselves.
 */

const encoder = new TextEncoder();

/** Space roles as encoded in grants. */
export const ROLE = { viewer: 1, editor: 2, owner: 3 } as const;
export type RoleNumber = (typeof ROLE)[keyof typeof ROLE];

// ---------- Encoding ---------- //

/** A UUID string as its 16 raw bytes. Throws on anything that isn't a UUID. */
export function uuidBytes(id: string): Uint8Array<ArrayBuffer> {
  const hex = id.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error(`Not a UUID: ${id}`);
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

/** Concatenates byte strings and ASCII labels into one message. */
function concat(...parts: Array<Uint8Array | string>): Uint8Array<ArrayBuffer> {
  const chunks = parts.map((part) =>
    typeof part === "string" ? encoder.encode(part) : part,
  );
  const out = new Uint8Array(
    chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Big-endian u32. */
function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

/** Big-endian u64 from a millisecond timestamp. */
function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

// ---------- Verification ---------- //

/** Verifies an Ed25519 signature. Returns false for malformed keys or signatures, never throws. */
export async function verifyEd25519(
  publicKey: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      Uint8Array.from(publicKey),
      "Ed25519",
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      Uint8Array.from(signature),
      message,
    );
  } catch {
    return false;
  }
}

/** The bytes an account signing key signs to certify a device (crypto.md §1). */
export function deviceCertificateMessage(input: {
  accountId: string;
  deviceId: string;
  signPk: Uint8Array;
  encPk: Uint8Array;
  certifiedAtMs: number;
}): Uint8Array<ArrayBuffer> {
  return concat(
    "cilica/device-cert/v1",
    uuidBytes(input.accountId),
    uuidBytes(input.deviceId),
    input.signPk,
    input.encPk,
    u64(input.certifiedAtMs),
  );
}

/** The bytes a granting device signs when it gives a member a space key (crypto.md §4). */
export async function spaceGrantMessage(input: {
  spaceId: string;
  epoch: number;
  memberId: string;
  role: number;
  granterDeviceId: string;
  wrapped: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", Uint8Array.from(input.wrapped)),
  );
  return concat(
    "cilica/space-grant/v1",
    uuidBytes(input.spaceId),
    u32(input.epoch),
    uuidBytes(input.memberId),
    Uint8Array.of(input.role),
    uuidBytes(input.granterDeviceId),
    digest,
  );
}

/**
 * The bytes an owner's device signs when it adds someone to a shared space, so the owner's
 * other devices only hand the key to people the owner added, never to someone the server listed
 * on its own:
 * `"cilica/share-member/v1" || space_id || SHA-256(email) || role(u8) || signer_device_id ||
 * signed_at_ms(u64)`, with the email trimmed and lowercased before hashing.
 */
export function shareMemberMessage(input: {
  spaceId: string;
  email: string;
  role: number;
  signerDeviceId: string;
  signedAtMs: number;
}): Uint8Array<ArrayBuffer> {
  return concat(
    "cilica/share-member/v1",
    uuidBytes(input.spaceId),
    new Bun.CryptoHasher("sha256")
      .update(input.email.trim().toLowerCase())
      .digest(),
    Uint8Array.of(input.role),
    uuidBytes(input.signerDeviceId),
    u64(input.signedAtMs),
  );
}

/**
 * The bytes a device signs to say it removed another device from the account (crypto.md §21), so
 * the account's devices believe a removal only one of them made.
 */
export function deviceRemovalMessage(input: {
  accountId: string;
  deviceId: string;
  signerDeviceId: string;
  signedAtMs: number;
}): Uint8Array<ArrayBuffer> {
  return concat(
    "cilica/device-removal/v1",
    uuidBytes(input.accountId),
    uuidBytes(input.deviceId),
    uuidBytes(input.signerDeviceId),
    u64(input.signedAtMs),
  );
}

/**
 * The bytes a device signs to re-attach itself to a new session after signing in again, proving
 * it still holds its device key. The server issues `challenge` and accepts it for five minutes; replaying it within that time only repeats the same rebind.
 */
export function deviceRebindMessage(
  deviceId: string,
  challenge: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return concat("cilica/device-rebind/v1", uuidBytes(deviceId), challenge);
}

// ---------- Account rotation (crypto.md §15) ---------- //

/** A parsed rotation statement: the account's move to the keys of `generation`. */
export interface RotationStatement {
  accountId: string;
  generation: number;
  signPk: Uint8Array;
  encPk: Uint8Array;
}

/**
 * Parses a rotation statement and checks it is signed by both the previous signing key and the
 * new one. Returns `null` when it's malformed or either signature fails.
 */
export async function verifyRotation(
  statement: Uint8Array,
  previousSignPk: Uint8Array,
): Promise<RotationStatement | null> {
  if (statement.byteLength !== 212) return null;
  const fields = statement.subarray(0, 84);
  const message = concat("cilica/account-rotation/v1", fields);
  const parsed: RotationStatement = {
    accountId: uuidString(statement.subarray(0, 16)),
    generation: new DataView(
      statement.buffer,
      statement.byteOffset + 16,
      4,
    ).getUint32(0),
    signPk: statement.slice(20, 52),
    encPk: statement.slice(52, 84),
  };
  const old = await verifyEd25519(
    previousSignPk,
    statement.subarray(84, 148),
    message,
  );
  const fresh = await verifyEd25519(
    parsed.signPk,
    statement.subarray(148, 212),
    message,
  );
  return old && fresh ? parsed : null;
}

// ---------- Passkey unlock (crypto.md §11) ---------- //

/** A parsed passkey certificate. */
export interface PasskeyCertificateFields {
  accountId: string;
  /** SHA-256 of the WebAuthn credential id, as the unpadded base64url text Better Auth stores. */
  credentialHash: Uint8Array;
  /** The X25519 passkey key the account's keys get sealed to. */
  publicKey: Uint8Array;
  createdAtMs: number;
}

/**
 * Parses a passkey certificate (152 bytes) and checks the account signing key signed it, or
 * returns `null`. The caller still checks the account and credential it names.
 */
export async function verifyPasskeyCertificate(
  certificate: Uint8Array,
  accountSignPk: Uint8Array,
): Promise<PasskeyCertificateFields | null> {
  if (certificate.byteLength !== 152) return null;
  const fields = certificate.subarray(0, 88);
  const parsed: PasskeyCertificateFields = {
    accountId: uuidString(certificate.subarray(0, 16)),
    credentialHash: certificate.slice(16, 48),
    publicKey: certificate.slice(48, 80),
    createdAtMs: Number(
      new DataView(
        certificate.buffer,
        certificate.byteOffset + 80,
        8,
      ).getBigUint64(0),
    ),
  };
  const ok = await verifyEd25519(
    accountSignPk,
    certificate.subarray(88),
    concat("cilica/passkey-cert/v1", fields),
  );
  return ok ? parsed : null;
}

/** SHA-256 of a passkey's credential id text, as a passkey certificate names it. */
export async function credentialHash(
  credentialId: string,
): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(credentialId)),
  );
}

// ---------- Password unlock (crypto.md §20) ---------- //

/** A parsed password certificate. */
export interface PasswordCertificateFields {
  accountId: string;
  /** The X25519 key, derived from the password's OPAQUE export key, the bundle is sealed to. */
  publicKey: Uint8Array;
  createdAtMs: number;
}

/**
 * Parses a password certificate (120 bytes: account id, public key, created-at, signature) and
 * checks the account signing key signed it, or returns `null`. The caller checks the account.
 */
export async function verifyPasswordCertificate(
  certificate: Uint8Array,
  accountSignPk: Uint8Array,
): Promise<PasswordCertificateFields | null> {
  if (certificate.byteLength !== 120) return null;
  const fields = certificate.subarray(0, 56);
  const parsed: PasswordCertificateFields = {
    accountId: uuidString(certificate.subarray(0, 16)),
    publicKey: certificate.slice(16, 48),
    createdAtMs: Number(
      new DataView(
        certificate.buffer,
        certificate.byteOffset + 48,
        8,
      ).getBigUint64(0),
    ),
  };
  const ok = await verifyEd25519(
    accountSignPk,
    certificate.subarray(56),
    concat("cilica/password-cert/v1", fields),
  );
  return ok ? parsed : null;
}

// ---------- Links (crypto.md §16) ---------- //

/** A parsed link certificate. */
export interface LinkCertificateFields {
  spaceId: string;
  linkId: string;
  role: number;
  signPk: Uint8Array;
  granterDeviceId: string;
}

/** Parses a link certificate and checks the granting device signed it, or returns `null`. */
export async function verifyLinkCertificate(
  certificate: Uint8Array,
  granterSignPk: Uint8Array,
): Promise<LinkCertificateFields | null> {
  if (certificate.byteLength !== 145) return null;
  const fields = certificate.subarray(0, 81);
  const parsed: LinkCertificateFields = {
    spaceId: uuidString(certificate.subarray(0, 16)),
    linkId: uuidString(certificate.subarray(16, 32)),
    role: certificate[32]!,
    signPk: certificate.slice(33, 65),
    granterDeviceId: uuidString(certificate.subarray(65, 81)),
  };
  const ok = await verifyEd25519(
    granterSignPk,
    certificate.subarray(81),
    concat("cilica/link-cert/v1", fields),
  );
  return ok ? parsed : null;
}

/** A parsed guest certificate. */
export interface GuestCertificateFields {
  spaceId: string;
  linkId: string;
  guestId: string;
  signPk: Uint8Array;
}

/** Parses a guest certificate and checks the link's signing key signed it, or returns `null`. */
export async function verifyGuestCertificate(
  certificate: Uint8Array,
  linkSignPk: Uint8Array,
): Promise<GuestCertificateFields | null> {
  if (certificate.byteLength !== 152) return null;
  const fields = certificate.subarray(0, 88);
  const parsed: GuestCertificateFields = {
    spaceId: uuidString(certificate.subarray(0, 16)),
    linkId: uuidString(certificate.subarray(16, 32)),
    guestId: uuidString(certificate.subarray(32, 48)),
    signPk: certificate.slice(48, 80),
  };
  const ok = await verifyEd25519(
    linkSignPk,
    certificate.subarray(88),
    concat("cilica/guest-cert/v1", fields),
  );
  return ok ? parsed : null;
}

/** The bytes a link's signing key signs to prove the link to the server. */
export function linkSessionMessage(
  linkId: string,
  challenge: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return concat("cilica/link-session/v1", uuidBytes(linkId), challenge);
}

/** 16 bytes as a lowercase UUID string. */
export function uuidString(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
