import { z } from "zod";

// ---------- Schema ---------- //

/** The process roles one server binary can take on. `all` runs every role in one process. */
export const ROLES = ["api", "realtime", "worker", "tasks"] as const;
export type Role = (typeof ROLES)[number];

/** Comma-separated list parser for environment variables. */
const csv = z.string().transform((value) =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean),
);

/** Words accepted for on and off, as `z.stringbool()` takes them. */
const ON = new Set(["true", "1", "yes", "on", "y", "enabled"]);
const OFF = new Set(["false", "0", "no", "off", "n", "disabled"]);

/**
 * How many reverse proxies stand in front of the server: `false` for none, `true` for one, or a
 * count. `1` and `0` read the same either way.
 */
const proxyHops = z
  .string()
  .trim()
  .toLowerCase()
  .refine((value) => ON.has(value) || OFF.has(value) || /^\d+$/.test(value), {
    message:
      "must be false, true (one proxy) or the number of proxies in front of the server",
  })
  .transform((value) =>
    ON.has(value) ? 1 : OFF.has(value) ? 0 : Number(value),
  )
  .pipe(z.number().int().min(0).max(10));

/** Base64 string that must decode to exactly 32 bytes. */
const key32 = z
  .string()
  .refine((value) => Buffer.from(value, "base64").byteLength === 32, {
    message:
      "must be 32 random bytes, base64-encoded (generate one with `cilica-server keygen`)",
  });

/**
 * Environment schema. Every setting the server needs before it can reach its database lives here.
 * Settings that can change at runtime (email, providers, sign-up policy) live in the database and
 * are managed from the admin dashboard; see `settings/`.
 */
const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),

  CILICA_ROLES: csv.default(["all"]).pipe(z.array(z.enum([...ROLES, "all"]))),
  CILICA_PUBLIC_URL: z.url(),
  CILICA_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  CILICA_HOST: z.string().default("0.0.0.0"),

  CILICA_ADMIN_ENABLED: z.stringbool().default(true),
  CILICA_ADMIN_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  /** Where admins reach the dashboard when it has its own port. Defaults to the public host on that port. */
  CILICA_ADMIN_URL: z.url().optional(),

  /**
   * A folder holding the web editor's build (the app repo's `apps/desktop/dist-web`), served at
   * `/app` instead of the release the server installs from GitHub. For development, or a server
   * that can't reach GitHub.
   */
  CILICA_WEB_EDITOR_DIR: z.string().min(1).optional(),
  /**
   * Where the server finds the web editor's releases: GitHub's API by default. For a mirror, or the
   * fake release server in `scripts/fake-web-editor-release.ts` when testing.
   */
  CILICA_WEB_EDITOR_RELEASES_URL: z.url({ protocol: /^https?$/ }).optional(),

  CILICA_MASTER_KEY: key32,
  CILICA_MASTER_KEY_PREVIOUS: key32.optional(),

  DATABASE_URL: z.url(),
  DATABASE_REPLICA_URL: z.url().optional(),
  DATABASE_POOL_SIZE: z.coerce.number().int().min(1).max(500).default(20),

  VALKEY_URL: z.url().optional(),

  CILICA_STORAGE: z.enum(["disk", "s3"]).default("disk"),
  CILICA_STORAGE_DIR: z.string().default("./data/blobs"),
  S3_BUCKET: z.string().optional(),
  S3_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),

  CILICA_WEBHOOKS_ALLOW_PRIVATE: z.stringbool().default(false),
  /** AI and transcription providers on this machine or a private network (a local Ollama, say). */
  CILICA_PROVIDERS_ALLOW_PRIVATE: z.stringbool().default(true),
  CILICA_MIGRATE_ON_START: z.stringbool().default(true),
  /**
   * Reverse proxies in front of the server that append to `X-Forwarded-For`: `false`, `true` (one)
   * or how many. The client's address is read that many entries from the end of the header.
   */
  CILICA_TRUSTED_PROXIES: proxyHops.default(0),
  /**
   * A header the proxy sets to the client's address itself, replacing any value the client sent
   * (`cf-connecting-ip`, say). Takes precedence over `X-Forwarded-For`.
   */
  CILICA_CLIENT_IP_HEADER: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]+$/, { message: "must be a header name" })
    .optional(),
  CILICA_LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  /** The `cilica-task-runner` binary. Defaults to one next to the server binary. */
  CILICA_TASK_RUNNER: z.string().optional(),
  /** Where task runner processes reach this server's API. Defaults to this node on loopback. */
  CILICA_RUNNER_API_URL: z.url().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

// ---------- Config ---------- //

/**
 * Validated, immutable server configuration read from the environment at start-up.
 *
 * Construction fails with a readable list of problems rather than letting a bad value surface
 * later as an obscure runtime error. Secrets are held as raw bytes and never included in
 * `describe()`, which is what gets logged.
 */
export class Config {
  readonly env: Env;
  readonly roles: ReadonlySet<Role>;
  readonly publicUrl: URL;
  readonly masterKey: Uint8Array<ArrayBuffer>;
  readonly previousMasterKey: Uint8Array<ArrayBuffer> | undefined;

  private constructor(env: Env) {
    this.env = env;

    // Expand `all` into every role
    const roles = env.CILICA_ROLES.includes("all")
      ? [...ROLES]
      : (env.CILICA_ROLES as Role[]);
    this.roles = new Set(roles);

    this.publicUrl = new URL(env.CILICA_PUBLIC_URL);
    this.masterKey = new Uint8Array(
      Buffer.from(env.CILICA_MASTER_KEY, "base64"),
    );
    this.previousMasterKey = env.CILICA_MASTER_KEY_PREVIOUS
      ? new Uint8Array(Buffer.from(env.CILICA_MASTER_KEY_PREVIOUS, "base64"))
      : undefined;
  }

  /** Parses the given environment (defaults to `process.env`) or throws a `ConfigError`. */
  static load(
    source: Record<string, string | undefined> = process.env,
  ): Config {
    const parsed = EnvSchema.safeParse(source);

    // Collect every problem so the operator can fix them in one go
    if (!parsed.success) {
      const problems = parsed.error.issues.map(
        (issue) => `${issue.path.join(".")}: ${issue.message}`,
      );
      throw new ConfigError(problems);
    }

    // Cross-field rules zod can't express cleanly
    const env = parsed.data;
    const problems: string[] = [];
    if (env.CILICA_STORAGE === "s3" && !env.S3_BUCKET) {
      problems.push("S3_BUCKET: required when CILICA_STORAGE is s3");
    }
    if (
      env.NODE_ENV === "production" &&
      new URL(env.CILICA_PUBLIC_URL).protocol !== "https:"
    ) {
      problems.push("CILICA_PUBLIC_URL: must use https in production");
    }
    if (env.CILICA_ADMIN_PORT === env.CILICA_PORT) {
      problems.push(
        "CILICA_ADMIN_PORT: must differ from CILICA_PORT (leave it unset to serve the dashboard on the main port)",
      );
    }
    // Passkeys belong to the public host, so the dashboard must be on it or under it
    if (env.CILICA_ADMIN_URL) {
      const rp = new URL(env.CILICA_PUBLIC_URL).hostname;
      const admin = new URL(env.CILICA_ADMIN_URL).hostname;
      if (admin !== rp && !admin.endsWith(`.${rp}`))
        problems.push(
          `CILICA_ADMIN_URL: must be on ${rp} or one of its subdomains, or passkeys won't work in the dashboard`,
        );
    }

    // Task runners call the API; a node without it has no listener on its own port
    const roles = env.CILICA_ROLES.includes("all") ? ROLES : env.CILICA_ROLES;
    if (
      roles.includes("tasks") &&
      !roles.includes("api") &&
      !env.CILICA_RUNNER_API_URL
    ) {
      problems.push(
        "CILICA_RUNNER_API_URL: required on a node that runs tasks without the api role (set it to an api node's internal address)",
      );
    }
    if (problems.length > 0) throw new ConfigError(problems);

    return new Config(env);
  }

  /** True outside production; enables dev-only conveniences such as rebuilding pages on load and verbose errors. */
  get isDevelopment(): boolean {
    return this.env.NODE_ENV !== "production";
  }

  /** True when more than one node may be running, so shared state must go through Valkey. */
  get isClustered(): boolean {
    return this.env.VALKEY_URL !== undefined;
  }

  /**
   * The origin admins open the dashboard on, or `undefined` when the dashboard is off. With
   * `CILICA_ADMIN_PORT` it's `CILICA_ADMIN_URL`, or the public host on the admin port.
   */
  get adminOrigin(): URL | undefined {
    if (!this.env.CILICA_ADMIN_ENABLED) return undefined;
    if (this.env.CILICA_ADMIN_PORT === undefined) return this.publicUrl;
    if (this.env.CILICA_ADMIN_URL) return new URL(this.env.CILICA_ADMIN_URL);
    const url = new URL(this.publicUrl.origin);
    url.port = String(this.env.CILICA_ADMIN_PORT);
    return url;
  }

  /** Where task runner processes on this node reach the API: an internal address, not the public one. */
  get runnerApiUrl(): string {
    return (
      this.env.CILICA_RUNNER_API_URL ??
      `http://127.0.0.1:${this.env.CILICA_PORT}`
    ).replace(/\/$/, "");
  }

  /** Whether this process runs the given role. */
  has(role: Role): boolean {
    return this.roles.has(role);
  }

  /** A log-safe summary of the configuration. Never includes secrets or credentials. */
  describe(): Record<string, unknown> {
    return {
      roles: [...this.roles],
      publicUrl: this.publicUrl.origin,
      port: this.env.CILICA_PORT,
      admin: this.env.CILICA_ADMIN_ENABLED
        ? (this.env.CILICA_ADMIN_PORT ?? "same port")
        : "off",
      storage: this.env.CILICA_STORAGE,
      webEditor: this.env.CILICA_WEB_EDITOR_DIR ? "folder" : "releases",
      webEditorReleases: this.env.CILICA_WEB_EDITOR_RELEASES_URL
        ? new URL(this.env.CILICA_WEB_EDITOR_RELEASES_URL).origin
        : "github",
      clustered: this.isClustered,
      replica: this.env.DATABASE_REPLICA_URL !== undefined,
    };
  }
}

/** Raised when the environment is missing or has invalid settings. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(
      `The server's settings have problems:\n  - ${problems.join("\n  - ")}`,
    );
    this.name = "ConfigError";
  }
}
