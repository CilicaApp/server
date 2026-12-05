/** Two-factor sign-in as an authenticator app does it, for tests that need a real two-factor session. */
import { createHmac } from "node:crypto";
import type { Services } from "../../src/services.ts";
import { passwordProof } from "./passwords.ts";

/** The harness's `request`: a path under the test server, JSON in `json`. */
type Request = (
  path: string,
  init?: RequestInit & { json?: unknown },
) => Promise<Response> | Response;

/**
 * Turns on two-factor for a signed-in account as the app does: `/two-factor/enable` with a
 * password proof, then the first code from the authenticator. Returns the secret, to make codes
 * from later on.
 */
export async function enableTwoFactor(
  request: Request,
  email: string,
  headers: RequestInit["headers"],
): Promise<string> {
  // Ask for a secret
  const { proof } = await passwordProof(request, email);
  const enabled = await request("/api/auth/two-factor/enable", {
    method: "POST",
    headers,
    json: { password: proof },
  });
  if (enabled.status !== 200)
    throw new Error(`two-factor enable: ${enabled.status}`);
  const { totpURI } = (await enabled.json()) as { totpURI: string };
  const secret = new URL(totpURI).searchParams.get("secret")!;

  // Confirm it with a first code
  const verified = await request("/api/auth/two-factor/verify-totp", {
    method: "POST",
    headers,
    json: { code: totp(secret) },
  });
  if (verified.status !== 200)
    throw new Error(`two-factor verify: ${verified.status}`);
  return secret;
}

/** The current six-digit code for a base32 TOTP secret (RFC 6238, SHA-1, 30 seconds). */
export function totp(secret: string, at = Date.now()): string {
  // The counter, as eight big-endian bytes
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));

  // HOTP's dynamic truncation (RFC 4226 §5.3)
  const mac = createHmac("sha1", base32(secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0xf;
  const value = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}

/** Decodes RFC 4648 base32, ignoring padding and case. */
function base32(text: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text.replace(/=+$/, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * Stands in for a two-factor sign-in where a test only needs the result: the account has
 * two-factor on, and its sessions so far signed in with it.
 */
export async function markTwoFactorSignIn(
  services: Services,
  userId: string,
): Promise<void> {
  await services.db.primary.execute(
    `UPDATE "user" SET two_factor_enabled = true WHERE id = '${userId}'`,
  );
  await services.db.primary.execute(
    `UPDATE session SET sign_in_method = 'two-factor' WHERE user_id = '${userId}'`,
  );
}
