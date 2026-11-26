import { deriveKey, hmacHex, safeEqual } from "../crypto/secret-box.ts";

/** Every job token starts with this, so the AI gateway can tell one from a session token. */
const PREFIX = "cilica-run.";

/** What a job token lets the runner do: act as `userId` for run `runId`, until `expiresAt`. */
export interface JobClaims {
  userId: string;
  runId: string;
  taskId: string;
  runnerId: string;
  /** Unix milliseconds. */
  expiresAt: number;
}

/**
 * Short-lived, HMAC-signed tokens for one task run (plan §12). The runner process carries one to
 * read the owner's personal space through `/api/v1/runner/*` and to use the AI gateway as the
 * owner, so its usage is metered to them. A token is only honoured while its run is running.
 */
export class JobTokens {
  private constructor(private readonly key: Uint8Array<ArrayBuffer>) {}

  /** Builds a signer whose key is derived from the master key for job tokens only. */
  static async create(masterKey: Uint8Array<ArrayBuffer>): Promise<JobTokens> {
    return new JobTokens(await deriveKey(masterKey, "task-runner-job-token"));
  }

  /** Whether a bearer token is a job token (it may still be forged or expired). */
  static isJobToken(token: string): boolean {
    return token.startsWith(PREFIX);
  }

  /** A token for one run. */
  issue(claims: JobClaims): string {
    const body = JSON.stringify(claims);
    return `${PREFIX}${Buffer.from(body).toString("base64url")}.${hmacHex(this.key, body)}`;
  }

  /** Reads a token, or returns `null` if it's forged, malformed or expired. */
  read(token: string): JobClaims | null {
    // The signature first, before anything in the body is trusted
    if (!JobTokens.isJobToken(token)) return null;
    const [encoded, mac] = token.slice(PREFIX.length).split(".");
    if (!encoded || !mac) return null;
    const body = Buffer.from(encoded, "base64url").toString();
    if (!safeEqual(mac, hmacHex(this.key, body))) return null;

    // Then its shape and expiry
    try {
      const claims = JSON.parse(body) as JobClaims;
      const complete = [
        claims.userId,
        claims.runId,
        claims.taskId,
        claims.runnerId,
      ].every((part) => typeof part === "string" && part.length > 0);
      if (
        !complete ||
        typeof claims.expiresAt !== "number" ||
        claims.expiresAt < Date.now()
      )
        return null;
      return claims;
    } catch {
      return null;
    }
  }
}
