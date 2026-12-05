import { Accounts } from "./account/accounts.ts";
import { Organizations } from "./account/organizations.ts";
import { FactorNotice } from "./account/factor-notice.ts";
import { AccountPurge } from "./account/purge.ts";
import { ApiKeys } from "./manage/api-keys.ts";
import { PlanAdmin } from "./plans/plan-admin.ts";
import { Webhooks } from "./webhooks/webhooks.ts";
import { AuditLog } from "./audit/audit-log.ts";
import { type Auth, createAuth } from "./auth/auth.ts";
import { OpaquePasswords } from "./auth/opaque.ts";
import { AuthRateLimitStore } from "./auth/rate-limit-store.ts";
import { Capabilities } from "./capabilities/capabilities.ts";
import type { Config } from "./config.ts";
import { Reseal } from "./crypto/reseal.ts";
import { deriveKey, SecretBox } from "./crypto/secret-box.ts";
import { Database } from "./db/database.ts";
import { Mailer } from "./email/mailer.ts";
import { EmailOutbox } from "./email/outbox.ts";
import { EmailTemplates } from "./email/templates.ts";
import { JobQueue } from "./jobs/queue.ts";
import { Logger } from "./logger.ts";
import { Keys } from "./keys/keys.ts";
import { PasskeyUnlock } from "./keys/passkeys.ts";
import { PasswordUnlock } from "./keys/password-unlock.ts";
import { KeyRelays } from "./keys/relays.ts";
import { KeyReset } from "./keys/reset.ts";
import { Entitlements } from "./plans/entitlements.ts";
import { WebEditorAccess } from "./web-editor/access.ts";
import { WebEditorFiles } from "./web-editor/files.ts";
import { WebEditorReleases } from "./web-editor/release.ts";
import { WebEditorUpdates } from "./web-editor/updates.ts";
import { Settings } from "./settings/settings.ts";
import { type BlobStore, createBlobStore } from "./storage/blob-store.ts";
import { SpaceEraser } from "./sync/erase.ts";
import { Sync } from "./sync/sync.ts";
import { type Hub, LocalHub, ValkeyHub } from "./realtime/hub.ts";
import { Realtime } from "./realtime/realtime.ts";
import { AiGateway } from "./ai/gateway.ts";
import { AiProviders } from "./ai/providers.ts";
import { CircuitBreaker } from "./limits/circuit-breaker.ts";
import { type Limiter, LocalLimiter, ValkeyLimiter } from "./limits/limiter.ts";
import { UpstreamPolicy } from "./providers/upstream.ts";
import { TranscriptionProviders } from "./transcription/providers.ts";
import { TranscriptionRelay } from "./transcription/relay.ts";
import { Metering } from "./usage/metering.ts";
import { JobTokens } from "./tasks/job-tokens.ts";
import { RemoteTasks } from "./tasks/remote-tasks.ts";
import { RunnerBinary } from "./tasks/runner-binary.ts";
import { RunnerKeys } from "./tasks/runner-keys.ts";
import { LinkAccess } from "./sharing/links.ts";
import { Moderation } from "./sharing/moderation.ts";
import { Sharing } from "./sharing/sharing.ts";

/** Every service, by name. */
export interface ServiceParts {
  config: Config;
  logger: Logger;
  db: Database;
  box: SecretBox;
  audit: AuditLog;
  settings: Settings;
  queue: JobQueue;
  mailer: Mailer;
  outbox: EmailOutbox;
  templates: EmailTemplates;
  auth: Auth;
  capabilities: Capabilities;
  entitlements: Entitlements;
  accounts: Accounts;
  keys: Keys;
  passkeys: PasskeyUnlock;
  passwordUnlock: PasswordUnlock;
  passwords: OpaquePasswords;
  relays: KeyRelays;
  keyReset: KeyReset;
  blobStore: BlobStore;
  sync: Sync;
  hub: Hub;
  realtime: Realtime;
  apiKeys: ApiKeys;
  webhooks: Webhooks;
  planAdmin: PlanAdmin;
  organizations: Organizations;
  purge: AccountPurge;
  reseal: Reseal;
  limiter: Limiter;
  metering: Metering;
  aiProviders: AiProviders;
  aiGateway: AiGateway;
  transcriptionProviders: TranscriptionProviders;
  transcription: TranscriptionRelay;
  runnerBinary: RunnerBinary;
  runnerKeys: RunnerKeys;
  jobTokens: JobTokens;
  remoteTasks: RemoteTasks;
  webEditor: WebEditorAccess;
  webEditorUpdates: WebEditorUpdates;
  sharing: Sharing;
  links: LinkAccess;
  moderation: Moderation;
}

/**
 * Every long-lived service in one place, built once at start-up and shared by all roles in the
 * process. Construction order follows dependencies; nothing here starts background work, which is
 * left to the role runners in `main.ts`.
 */
export class Services implements ServiceParts {
  declare readonly config: Config;
  declare readonly logger: Logger;
  declare readonly db: Database;
  declare readonly box: SecretBox;
  declare readonly audit: AuditLog;
  declare readonly settings: Settings;
  declare readonly queue: JobQueue;
  declare readonly mailer: Mailer;
  declare readonly outbox: EmailOutbox;
  declare readonly templates: EmailTemplates;
  declare readonly auth: Auth;
  declare readonly capabilities: Capabilities;
  declare readonly entitlements: Entitlements;
  declare readonly accounts: Accounts;
  declare readonly keys: Keys;
  declare readonly passkeys: PasskeyUnlock;
  declare readonly passwordUnlock: PasswordUnlock;
  declare readonly passwords: OpaquePasswords;
  declare readonly relays: KeyRelays;
  declare readonly keyReset: KeyReset;
  declare readonly blobStore: BlobStore;
  declare readonly sync: Sync;
  declare readonly hub: Hub;
  declare readonly realtime: Realtime;
  declare readonly apiKeys: ApiKeys;
  declare readonly webhooks: Webhooks;
  declare readonly planAdmin: PlanAdmin;
  declare readonly organizations: Organizations;
  declare readonly purge: AccountPurge;
  declare readonly reseal: Reseal;
  declare readonly limiter: Limiter;
  declare readonly metering: Metering;
  declare readonly aiProviders: AiProviders;
  declare readonly aiGateway: AiGateway;
  declare readonly transcriptionProviders: TranscriptionProviders;
  declare readonly transcription: TranscriptionRelay;
  declare readonly runnerBinary: RunnerBinary;
  declare readonly runnerKeys: RunnerKeys;
  declare readonly jobTokens: JobTokens;
  declare readonly remoteTasks: RemoteTasks;
  declare readonly webEditor: WebEditorAccess;
  declare readonly webEditorUpdates: WebEditorUpdates;
  declare readonly sharing: Sharing;
  declare readonly links: LinkAccess;
  declare readonly moderation: Moderation;

  private constructor(parts: ServiceParts) {
    Object.assign(this, parts);
  }

  /** Builds all services from the configuration. Connects lazily; the first query opens the pool. */
  static async create(config: Config): Promise<Services> {
    // Logging, with email fingerprints keyed from the master key
    const logger = new Logger({
      level: config.env.CILICA_LOG_LEVEL,
      fingerprintKey: await deriveKey(config.masterKey, "log-fingerprint"),
    });

    // Storage and secrets
    const db = Database.open(config);
    const box = await SecretBox.create(
      config.masterKey,
      config.previousMasterKey,
    );
    const audit = new AuditLog(db);
    const settings = new Settings(db, box, audit);

    // Background work and email
    const queue = new JobQueue(db.sql, logger.child({ component: "jobs" }));
    const mailer = new Mailer(
      settings,
      logger.child({ component: "email" }),
      config.env.NODE_ENV === "development",
    );
    const outbox = new EmailOutbox(queue, box);
    const templates = new EmailTemplates(() => settings.get("server.name"));

    // Outgoing webhooks, before accounts so every new account reaches them
    const webhooks = new Webhooks(
      db,
      box,
      queue,
      audit,
      logger.child({ component: "webhooks" }),
      config.env.CILICA_WEBHOOKS_ALLOW_PRIVATE,
    );

    // Limits shared across nodes
    const limiter: Limiter = config.env.VALKEY_URL
      ? new ValkeyLimiter(config.env.VALKEY_URL)
      : new LocalLimiter();

    // Live updates and access that ended reach every node through the hub: Valkey when there's
    // more than one node. Ended sessions use it from the start, so it comes before accounts
    const hub = config.env.VALKEY_URL
      ? new ValkeyHub(
          config.env.VALKEY_URL,
          logger.child({ component: "realtime" }),
        )
      : new LocalHub();

    // Accounts and the public description of this server. Plans and passkeys that unlock come
    // first: Better Auth checks organisation seats, and removing a passkey through it marks the
    // account for a rotation. Sign-in limits share the nodes' count when clustered; a single node
    // keeps Better Auth's own in-memory count
    const entitlements = new Entitlements(db);
    const passkeys = new PasskeyUnlock(db, audit);
    const factorNotice = new FactorNotice(
      db,
      audit,
      outbox,
      templates,
      config.publicUrl,
    );
    const passwordUnlock = new PasswordUnlock(db, audit);
    const passwords = await OpaquePasswords.create({
      db,
      box,
      limiter,
      settings,
      masterKey: config.masterKey,
    });
    const auth = await createAuth({
      config,
      db,
      settings,
      outbox,
      templates,
      passkeys,
      passwords,
      passwordUnlock,
      entitlements,
      // A webhook that can't be queued is logged, never a failed sign-up for an account that exists
      onAccountCreated: (account) =>
        webhooks
          .emit("account.created", {
            accountId: account.id,
            email: account.email,
          })
          .catch((error) =>
            logger.error("account.created webhook not queued", {
              accountId: account.id,
              error,
            }),
          ),
      // A session that ends closes the sockets it opened, on every node
      onSessionEnded: (session) => hub.control({ sessionId: session.id }),
      // An admin hears about their first passkey or two-factor; a notice that can't be queued is
      // logged, never a failed enrolment for a factor that's saved
      onSignInFactorAdded: (userId, factor) =>
        factorNotice.added(userId, factor).catch((error) =>
          logger.error("sign-in factor notice not queued", {
            userId,
            factor,
            error,
          }),
        ),
      rateLimitStore: config.isClustered
        ? new AuthRateLimitStore(limiter)
        : undefined,
    });
    const capabilities = new Capabilities(settings);
    const accounts = new Accounts(db, auth, audit, outbox, templates);

    // Encryption keys and devices
    const keys = await Keys.create(
      db,
      auth,
      audit,
      passkeys,
      passwordUnlock,
      config.masterKey,
    );

    // Blob storage, shared by encrypted sync data and the installed web editor
    const blobStore = await createBlobStore(config);

    // The web editor: a folder, or the release the server installs from GitHub and keeps up to date
    const webEditorLogger = logger.child({ component: "web-editor" });
    const webEditorFiles = WebEditorFiles.create(config, {
      db,
      blobs: blobStore,
      logger: webEditorLogger,
    });
    const webEditor = new WebEditorAccess(
      settings,
      entitlements,
      webEditorFiles,
    );
    const webEditorUpdates = new WebEditorUpdates({
      db,
      settings,
      queue,
      blobs: blobStore,
      audit,
      files: webEditorFiles,
      releases: new WebEditorReleases({
        api: config.env.CILICA_WEB_EDITOR_RELEASES_URL,
      }),
      logger: webEditorLogger,
    });
    webEditorUpdates.watchSettings();
    capabilities.register("webEditor", async () =>
      (await webEditor.serverState()) === "ready" ? {} : null,
    );

    // Encrypted sync data
    const sync = new Sync(db, entitlements, blobStore, queue);
    const spaces = new SpaceEraser(db, blobStore);

    // Links people open without an account
    const links = await LinkAccess.create(
      db,
      settings,
      limiter,
      config.masterKey,
    );

    // Handing keys between the app and a browser, and the page that does it (`/unlock`), which
    // needs the web build but not the web editor (passkey sign-in is always offered)
    const relays = new KeyRelays(db, limiter);
    capabilities.register("passkeyUnlock", async () =>
      (await webEditor.files.available()) ? {} : null,
    );

    // Live updates (the hub, made earlier, fans them out)
    const realtime = await Realtime.create(
      sync,
      hub,
      logger.child({ component: "realtime" }),
      config.masterKey,
      links,
      limiter,
      webEditor,
      keys,
    );

    // Administration: management API keys, plans, organisations (account deletion follows sharing)
    const apiKeys = new ApiKeys(db, box, audit);
    const planAdmin = new PlanAdmin(db, audit);
    const organizations = new Organizations(db, entitlements, audit);
    const reseal = new Reseal(
      db,
      box,
      auth,
      logger.child({ component: "reseal" }),
    );

    // Entitlement changes reach the affected devices at once, and subscribed services
    planAdmin.onChange(async (userIds, change) => {
      for (const userId of userIds) {
        webEditor.forget(userId);
        await realtime.entitlementsChanged(userId);
      }
      await webhooks.emit("entitlement.changed", change);
    });

    // Shared notes: members, invites, links, and what admins see of them
    const sharing = new Sharing({
      db,
      keys,
      audit,
      entitlements,
      settings,
      limiter,
      outbox,
      templates,
      webhooks,
      realtime,
      blobs: blobStore,
      publicUrl: config.publicUrl,
    });
    const moderation = new Moderation(db, sharing);
    realtime.setPresencePolicy((access) =>
      sharing.collaborationAllowed(access.ownerId, access.kind),
    );
    webEditor.allowGuests((userId) => sharing.hasSharedAccess(userId));
    capabilities.register("sharing", () => sharing.feature("sharing"));
    capabilities.register("linkSharing", () => sharing.feature("linkSharing"));
    capabilities.register("collaboration", () =>
      sharing.feature("collaboration"),
    );

    // Deleting an account, and starting over for someone who lost every way to unlock: both leave
    // the shared spaces the person was in, which then owe a new key
    const purge = new AccountPurge(db, auth, spaces, sharing, queue, audit);
    const keyReset = new KeyReset(
      db,
      auth,
      keys,
      passkeys,
      spaces,
      sharing,
      realtime,
      audit,
      outbox,
      templates,
      config.publicUrl,
    );

    // AI gateway and cloud transcription: providers, metering, and limits shared across nodes
    const breaker = new CircuitBreaker();
    const policy = new UpstreamPolicy(
      config.env.CILICA_PROVIDERS_ALLOW_PRIVATE,
    );
    const metering = new Metering(
      db,
      entitlements,
      webhooks,
      logger.child({ component: "metering" }),
    );
    const aiProviders = new AiProviders(db, box, audit, policy);
    const aiGateway = new AiGateway(
      aiProviders,
      metering,
      limiter,
      breaker,
      policy,
      logger.child({ component: "ai" }),
    );
    const transcriptionProviders = new TranscriptionProviders(
      db,
      box,
      audit,
      policy,
    );
    const transcription = await TranscriptionRelay.create(
      {
        providers: transcriptionProviders,
        metering,
        limiter,
        breaker,
        policy,
        logger: logger.child({ component: "transcription" }),
        devices: keys,
        hub,
      },
      config.masterKey,
    );
    capabilities.register("ai", () => aiProviders.feature());
    capabilities.register("transcription", () =>
      transcriptionProviders.feature(),
    );

    // Remote scheduled tasks: the Rust task runner, its keys, and the tasks people hand it
    const runnerBinary = RunnerBinary.locate(config.env.CILICA_TASK_RUNNER);
    const runnerKeys = new RunnerKeys(db, box, audit);
    const jobTokens = await JobTokens.create(config.masterKey);
    const remoteTasks = new RemoteTasks(
      db,
      box,
      settings,
      entitlements,
      runnerKeys,
      audit,
      async () => (await aiProviders.feature()) !== null,
    );
    capabilities.register("remoteTasks", () => remoteTasks.feature());

    return new Services({
      runnerBinary,
      runnerKeys,
      jobTokens,
      remoteTasks,
      limiter,
      metering,
      aiProviders,
      aiGateway,
      transcriptionProviders,
      transcription,
      apiKeys,
      webhooks,
      planAdmin,
      organizations,
      purge,
      reseal,
      config,
      logger,
      db,
      box,
      audit,
      settings,
      queue,
      mailer,
      outbox,
      templates,
      auth,
      capabilities,
      entitlements,
      accounts,
      keys,
      passkeys,
      passwordUnlock,
      passwords,
      relays,
      keyReset,
      blobStore,
      sync,
      hub,
      realtime,
      webEditor,
      webEditorUpdates,
      sharing,
      links,
      moderation,
    });
  }

  /** Closes connections. Call after every role has stopped. */
  async close(): Promise<void> {
    // Valkey connections first: an open one keeps one-off commands such as `migrate` from exiting
    await this.hub.close();
    await this.limiter.close();
    await this.db.close();
  }
}
