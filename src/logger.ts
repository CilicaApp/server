/** Log levels in increasing order of severity. */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

/** Construction options for `Logger`. */
export interface LoggerOptions {
  level?: LogLevel;
  fields?: Record<string, unknown>;
  sink?: (line: string) => void;
  fingerprintKey?: Uint8Array<ArrayBuffer>;
}

/**
 * Field names whose values are never written to logs. Matching is case-insensitive and by
 * substring, so `apiKey`, `x-api-key` and `providerApiKey` are all caught.
 */
const SECRET_FIELDS = [
  "password",
  "secret",
  "token",
  "authorization",
  "cookie",
  "apikey",
  "api_key",
  "key",
  "signature",
  "ciphertext",
  "body",
  "content",
  "plaintext",
  "wrap",
  "seal",
  // PKCE values from desktop sign-in (`code_verifier`, `code_challenge`)
  "verifier",
  "challenge",
];

/** Field names holding email addresses, logged only as a short non-reversible fingerprint. */
const EMAIL_FIELDS = ["email"];

/**
 * A string value that is an email address on its own, fingerprinted whatever its field is called
 * (a mail's `to`, an invite's `recipient`). URLs with credentials (`user@host/…`) don't match.
 */
const EMAIL_VALUE = /^[^\s@/:<>]+@[^\s@/:<>]+\.[^\s@/:<>]+$/;

/**
 * Structured JSON logger with redaction built in.
 *
 * Logs never contain content, keys, tokens or plain email addresses (plan §16). Redaction is by
 * field name, so callers pass structured fields rather than interpolating values into the
 * message. A test sends marker strings through every path and fails if they reach a log line.
 */
export class Logger {
  private readonly level: LogLevel;
  private readonly fields: Record<string, unknown>;
  private readonly sink: (line: string) => void;
  private readonly fingerprintKey: Uint8Array<ArrayBuffer>;

  /**
   * `fingerprintKey` keys the email fingerprints, so a log reader can't confirm a guessed address
   * by hashing it. Pass a key derived from the master key; the default suits tests only.
   */
  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? "info";
    this.fields = options.fields ?? {};
    this.sink = options.sink ?? ((line) => process.stdout.write(`${line}\n`));
    this.fingerprintKey =
      options.fingerprintKey ?? crypto.getRandomValues(new Uint8Array(32));
  }

  /** A logger that adds `fields` to every line it writes. */
  child(fields: Record<string, unknown>): Logger {
    return new Logger({
      level: this.level,
      fields: { ...this.fields, ...fields },
      sink: this.sink,
      fingerprintKey: this.fingerprintKey,
    });
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.write("debug", message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.write("info", message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.write("warn", message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.write("error", message, fields);
  }

  /** Formats, redacts and writes one line if the level is enabled. */
  private write(
    level: LogLevel,
    message: string,
    fields?: Record<string, unknown>,
  ): void {
    if (LEVELS[level] < LEVELS[this.level]) return;

    // Merge context, then redact before serialising
    const record = redact(
      { ...this.fields, ...fields },
      this.fingerprintKey,
    ) as Record<string, unknown>;
    this.sink(
      JSON.stringify({
        time: new Date().toISOString(),
        level,
        message,
        ...record,
      }),
    );
  }
}

// ---------- Redaction ---------- //

/**
 * Returns a copy of `value` with secret fields removed and emails fingerprinted with `key`, or
 * left readable when `key` is `null` (the audit log, where admins need to see whose account changed).
 */
export function redact(
  value: unknown,
  key: Uint8Array<ArrayBuffer> | null,
  depth = 0,
): unknown {
  // Errors keep their name and message, never their attached properties
  if (value instanceof Error)
    return { name: value.name, message: value.message };
  // Addresses are fingerprinted by what they look like, not only by field name
  if (key && typeof value === "string" && EMAIL_VALUE.test(value.trim()))
    return fingerprint(value, key);
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((item) => redact(item, key, depth + 1));
  if (value instanceof Uint8Array || value instanceof ArrayBuffer)
    return "[bytes]";

  // Walk object fields, replacing anything sensitive by name
  const out: Record<string, unknown> = {};
  for (const [field, inner] of Object.entries(value)) {
    const name = field.toLowerCase();
    if (SECRET_FIELDS.some((secret) => name.includes(secret))) {
      out[field] = "[redacted]";
    } else if (
      key &&
      EMAIL_FIELDS.some((email) => name.includes(email)) &&
      typeof inner === "string"
    ) {
      out[field] = fingerprint(inner, key);
    } else {
      out[field] = redact(inner, key, depth + 1);
    }
  }
  return out;
}

/** A short, stable, non-reversible tag for correlating log lines about the same email. */
function fingerprint(value: string, key: Uint8Array<ArrayBuffer>): string {
  const digest = new Bun.CryptoHasher("sha256", key)
    .update(value.trim().toLowerCase())
    .digest("hex");
  return `email:${digest.slice(0, 10)}`;
}
