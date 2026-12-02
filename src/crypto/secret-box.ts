/**
 * Server-side secret handling: deriving purpose keys from the master key and encrypting the
 * server's own secrets at rest.
 *
 * This is NOT where people's content is encrypted. Content is end-to-end encrypted on their
 * devices and the server only ever holds ciphertext it can't open. This module protects things
 * the server must be able to use itself: provider API keys, SMTP credentials, webhook signing
 * secrets, two-factor secrets and similar.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Sealed values start with this tag so the format can change later without ambiguity. */
const FORMAT = "cs1";

// ---------- Key derivation ---------- //

/**
 * Derives independent 32-byte subkeys from a master key with HKDF-SHA-256, one per purpose.
 * Two purposes never share key material, so leaking one derived key exposes nothing else.
 */
export async function deriveKey(
  master: Uint8Array<ArrayBuffer>,
  purpose: string,
): Promise<Uint8Array<ArrayBuffer>> {
  // Import the master key as HKDF input keying material
  const ikm = await crypto.subtle.importKey("raw", master, "HKDF", false, [
    "deriveBits",
  ]);

  // Expand with the purpose as the info string
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("cilica-server/v1"),
      info: encoder.encode(purpose),
    },
    ikm,
    256,
  );
  return new Uint8Array(bits);
}

/** A short, non-secret identifier for a key, so a sealed value records which key sealed it. */
function keyId(key: Uint8Array<ArrayBuffer>): string {
  const digest = new Bun.CryptoHasher("sha256").update(key).digest("hex");
  return digest.slice(0, 8);
}

// ---------- SecretBox ---------- //

/** One AES-256-GCM key together with its identifier. */
interface Keyring {
  id: string;
  key: CryptoKey;
}

/**
 * Encrypts and decrypts the server's secrets at rest with AES-256-GCM.
 *
 * Each sealed value records the id of the key that sealed it. Opening tries the current key and,
 * during a rotation, the previous one; `needsReseal` tells the caller when a value should be
 * re-encrypted under the current key. Every value is bound to a context string (for example
 * `setting:smtp.password`), so a ciphertext copied into another row fails to open.
 */
export class SecretBox {
  private constructor(
    private readonly current: Keyring,
    private readonly previous: Keyring | undefined,
  ) {}

  /** Builds a box from the master key (and the previous one during a rotation). */
  static async create(
    master: Uint8Array<ArrayBuffer>,
    previousMaster?: Uint8Array<ArrayBuffer>,
  ): Promise<SecretBox> {
    // Derive the at-rest key from each master key
    const ring = async (
      masterKey: Uint8Array<ArrayBuffer>,
    ): Promise<Keyring> => {
      const raw = await deriveKey(masterKey, "secrets-at-rest");
      const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]);
      return { id: keyId(raw), key };
    };

    return new SecretBox(
      await ring(master),
      previousMaster ? await ring(previousMaster) : undefined,
    );
  }

  /** Encrypts `plaintext` bound to `context`. Returns `cs1.<keyId>.<base64url(iv || ciphertext)>`. */
  async seal(plaintext: string, context: string): Promise<string> {
    // Fresh 96-bit nonce per value
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
      this.current.key,
      encoder.encode(plaintext),
    );

    // Pack nonce and ciphertext together
    const packed = new Uint8Array(iv.byteLength + ciphertext.byteLength);
    packed.set(iv, 0);
    packed.set(new Uint8Array(ciphertext), iv.byteLength);
    return `${FORMAT}.${this.current.id}.${Buffer.from(packed).toString("base64url")}`;
  }

  /** Decrypts a value sealed for the same `context`. Throws if it was tampered with or moved. */
  async open(sealed: string, context: string): Promise<string> {
    // Parse the envelope and pick the key that sealed it
    const [format, id, body] = sealed.split(".");
    if (format !== FORMAT || !id || !body)
      throw new Error("Not a sealed value.");
    const ring = [this.current, this.previous].find(
      (candidate) => candidate?.id === id,
    );
    if (!ring)
      throw new Error(
        "This value was sealed with a key the server no longer has.",
      );

    // Split nonce from ciphertext and decrypt
    const packed = Buffer.from(body, "base64url");
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: packed.subarray(0, 12),
        additionalData: encoder.encode(context),
      },
      ring.key,
      packed.subarray(12),
    );
    return decoder.decode(plaintext);
  }

  /** How every value sealed with the current key starts, for finding the ones that aren't. */
  get currentPrefix(): string {
    return `${FORMAT}.${this.current.id}.`;
  }

  /** True when `sealed` was made with an older key and should be sealed again. */
  needsReseal(sealed: string): boolean {
    return sealed.split(".")[1] !== this.current.id;
  }
}

// ---------- Tokens and hashes ---------- //

/** A random URL-safe token with `bytes` bytes of entropy. */
export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString(
    "base64url",
  );
}

/** SHA-256 hex digest, used to store tokens and API keys without keeping them. */
export function sha256Hex(value: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

/** HMAC-SHA-256 hex digest. */
export function hmacHex(
  key: string | Uint8Array<ArrayBuffer>,
  message: string | Uint8Array<ArrayBuffer>,
): string {
  return new Bun.CryptoHasher("sha256", key).update(message).digest("hex");
}

/** Constant-time comparison of two strings, so checks don't leak how much of a secret matched. */
export function safeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.byteLength !== right.byteLength) return false;
  return crypto.timingSafeEqual(left, right);
}
