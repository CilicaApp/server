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
 * The bytes a device signs to re-attach itself to a new session after signing in again, proving
 * it still holds its device key. The server issues `challenge` and accepts it for five minutes; replaying it within that time only repeats the same rebind.
 */
export function deviceRebindMessage(
  deviceId: string,
  challenge: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return concat("cilica/device-rebind/v1", uuidBytes(deviceId), challenge);
}
