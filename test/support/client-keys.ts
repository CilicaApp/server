/**
 * A stand-in for the client's crypto core in server tests. It makes real Ed25519 keys and
 * signatures in the exact formats the server checks, and random bytes for sealed values (which
 * the server never opens).
 */
import {
  deviceCertificateMessage,
  ROLE,
  spaceGrantMessage,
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
  ])) as CryptoKeyPair;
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

/** Random bytes standing in for a sealed value or an X25519 public key. */
export function random(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

/** base64url, as the API expects bytes. */
export const b64 = (value: Uint8Array) =>
  Buffer.from(value).toString("base64url");

/** A device with keys and a certificate signed by the account key. */
export async function certifiedDevice(
  accountId: string,
  accountKey: SigningKey,
  name = "Test Mac",
) {
  const sign = await signingKey();
  const id = Bun.randomUUIDv7();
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
  spaceId: string,
  epoch: number,
  memberId: string,
  role: number = ROLE.owner,
) {
  const wrapped = random(80);
  const signature = await deviceKey.sign(
    await spaceGrantMessage({ spaceId, epoch, memberId, role, wrapped }),
  );
  return {
    userId: memberId,
    role,
    wrapped: b64(wrapped),
    signature: b64(signature),
  };
}
