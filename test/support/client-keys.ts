/**
 * A stand-in for the client's crypto core in server tests. It makes real Ed25519 keys and
 * signatures in the exact formats the server checks, and random bytes for sealed values (which
 * the server never opens).
 */
import {
  deviceCertificateMessage,
  deviceRemovalMessage,
  ROLE,
  shareMemberMessage,
  spaceGrantMessage,
  uuidBytes,
} from "../../src/crypto/signatures.ts";

/** An Ed25519 key pair with its raw public key. */
export interface SigningKey {
  publicKey: Uint8Array;
  sign(message: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
}

/** Makes an Ed25519 key pair. */
export async function signingKey(): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as CryptoKeyPair;
  return {
    publicKey: new Uint8Array(
      await crypto.subtle.exportKey("raw", pair.publicKey),
    ),
    sign: async (message) =>
      new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, message),
      ),
  };
}

/**
 * A link's secret and the signing key it derives (crypto.md §16): Ed25519 from
 * `HKDF-SHA256(ikm = secret, salt = space_id, info = "cilica/link-sign/v1")`, as the app makes it.
 */
export async function linkKeys(
  spaceId: string,
): Promise<{ secret: string; key: SigningKey }> {
  const secret = random(32);
  const ikm = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveBits",
  ]);
  const seed = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: uuidBytes(spaceId),
        info: new TextEncoder().encode("cilica/link-sign/v1"),
      },
      ikm,
      256,
    ),
  );
  const pkcs8 = new Uint8Array(48);
  pkcs8.set(Buffer.from("302e020100300506032b657004220420", "hex"));
  pkcs8.set(seed, 16);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  return {
    secret: Buffer.from(secret).toString("base64url"),
    key: {
      publicKey: new Uint8Array(Buffer.from(jwk.x!, "base64url")),
      sign: async (message) =>
        new Uint8Array(
          await crypto.subtle.sign("Ed25519", privateKey, message),
        ),
    },
  };
}

/** Random bytes standing in for a sealed value or an X25519 public key. */
export function random(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

/** base64url, as the API expects bytes. */
export const b64 = (value: Uint8Array) =>
  Buffer.from(value).toString("base64url");

/** A device with keys and a certificate signed by the account key, with a new id unless given one. */
export async function certifiedDevice(
  accountId: string,
  accountKey: SigningKey,
  name = "Test Mac",
  id = Bun.randomUUIDv7(),
) {
  const sign = await signingKey();
  const encPk = random(32);
  const certifiedAtMs = Date.now();
  const certificate = await accountKey.sign(
    deviceCertificateMessage({
      accountId,
      deviceId: id,
      signPk: sign.publicKey,
      encPk,
      certifiedAtMs,
    }),
  );
  return {
    key: sign,
    json: {
      id,
      name,
      platform: "macos",
      signPk: b64(sign.publicKey),
      encPk: b64(encPk),
      certificate: b64(certificate),
      certifiedAtMs,
    },
  };
}

/** A signed grant of a space key to a member. */
export async function grant(
  deviceKey: SigningKey,
  deviceId: string,
  spaceId: string,
  epoch: number,
  memberId: string,
  role: number = ROLE.owner,
) {
  const wrapped = random(80);
  const signature = await deviceKey.sign(
    await spaceGrantMessage({
      spaceId,
      epoch,
      memberId,
      role,
      granterDeviceId: deviceId,
      wrapped,
    }),
  );
  return {
    userId: memberId,
    role,
    wrapped: b64(wrapped),
    signature: b64(signature),
  };
}

/**
 * The owner's statement that they added `email` with `role` to a shared space, signed by their
 * device, as the wire's `added` object.
 */
export async function memberStatement(
  deviceKey: SigningKey,
  deviceId: string,
  spaceId: string,
  email: string,
  role: number,
  atMs = Date.now(),
) {
  const signature = await deviceKey.sign(
    shareMemberMessage({
      spaceId,
      email,
      role,
      signerDeviceId: deviceId,
      signedAtMs: atMs,
    }),
  );
  return { deviceId, atMs, signature: b64(signature) };
}

/**
 * A device's signed statement that it removed `deviceId` from the account (crypto.md §21), as the
 * body of `DELETE /devices/:id`.
 */
export async function removalStatement(
  signerKey: SigningKey,
  signerDeviceId: string,
  accountId: string,
  deviceId: string,
  atMs = Date.now(),
) {
  const signature = await signerKey.sign(
    deviceRemovalMessage({
      accountId,
      deviceId,
      signerDeviceId,
      signedAtMs: atMs,
    }),
  );
  return { atMs, signature: b64(signature) };
}

/** Builds a content envelope with a real header (crypto.md §7) and random ciphertext. */
export function envelope(input: {
  kind: number;
  spaceId: string;
  epoch: number;
  objectId: string;
  deviceId: string;
  bodyBytes?: number;
}): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(54);
  header[0] = 1;
  header[1] = input.kind;
  header.set(uuidBytes(input.spaceId), 2);
  new DataView(header.buffer).setUint32(18, input.epoch);
  header.set(uuidBytes(input.objectId), 22);
  header.set(uuidBytes(input.deviceId), 38);
  const rest = random(24 + (input.bodyBytes ?? 32) + 16 + 64);
  const out = new Uint8Array(header.byteLength + rest.byteLength);
  out.set(header);
  out.set(rest, header.byteLength);
  return out;
}

/** Concatenates byte strings and ASCII labels, as the signed messages are laid out. */
function join(...parts: Array<Uint8Array | string>): Uint8Array<ArrayBuffer> {
  const chunks = parts.map((part) =>
    typeof part === "string" ? new TextEncoder().encode(part) : part,
  );
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Big-endian integer bytes. */
function be(value: number, bytes: 4 | 8): Uint8Array {
  const out = new Uint8Array(bytes);
  const view = new DataView(out.buffer);
  if (bytes === 4) view.setUint32(0, value);
  else view.setBigUint64(0, BigInt(value));
  return out;
}

/** A rotation statement (crypto.md §15) moving `accountId` to `next`, signed by both keys. */
export async function rotationStatement(
  accountId: string,
  generation: number,
  previous: SigningKey,
  next: SigningKey,
  encPk: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const fields = join(
    uuidBytes(accountId),
    be(generation, 4),
    next.publicKey,
    encPk,
  );
  const message = join("cilica/account-rotation/v1", fields);
  return join(fields, await previous.sign(message), await next.sign(message));
}

/** A link certificate (crypto.md §16) signed by the owner's device. */
export async function linkCertificate(
  deviceKey: SigningKey,
  deviceId: string,
  spaceId: string,
  linkId: string,
  role: number,
  linkSignPk: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const fields = join(
    uuidBytes(spaceId),
    uuidBytes(linkId),
    Uint8Array.of(role),
    linkSignPk,
    uuidBytes(deviceId),
  );
  return join(
    fields,
    await deviceKey.sign(join("cilica/link-cert/v1", fields)),
  );
}

/** A guest certificate (crypto.md §16) signed by the link's key. */
export async function guestCertificate(
  linkKey: SigningKey,
  spaceId: string,
  linkId: string,
  guestId: string,
  guestSignPk: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const fields = join(
    uuidBytes(spaceId),
    uuidBytes(linkId),
    uuidBytes(guestId),
    guestSignPk,
    be(Date.now(), 8),
  );
  return join(fields, await linkKey.sign(join("cilica/guest-cert/v1", fields)));
}

/** A passkey certificate (crypto.md §11) for a credential id, signed by the account key. */
export async function passkeyCertificate(
  accountKey: SigningKey,
  accountId: string,
  credentialId: string,
  passkeyPk: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const credentialHash = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(credentialId),
    ),
  );
  const fields = join(
    uuidBytes(accountId),
    credentialHash,
    passkeyPk,
    be(Date.now(), 8),
  );
  return join(
    fields,
    await accountKey.sign(join("cilica/passkey-cert/v1", fields)),
  );
}

/** A password certificate (crypto.md §20) for a password key, signed by the account key. */
export async function passwordCertificate(
  accountKey: SigningKey,
  accountId: string,
  passwordPk: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const fields = join(uuidBytes(accountId), passwordPk, be(Date.now(), 8));
  return join(
    fields,
    await accountKey.sign(join("cilica/password-cert/v1", fields)),
  );
}
