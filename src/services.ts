import { Accounts } from "./account/accounts.ts";
import { Organizations } from "./account/organizations.ts";
import { AccountPurge } from "./account/purge.ts";
import { ApiKeys } from "./manage/api-keys.ts";
import { PlanAdmin } from "./plans/plan-admin.ts";
import { Webhooks } from "./webhooks/webhooks.ts";
import { AuditLog } from "./audit/audit-log.ts";
import { type Auth, createAuth } from "./auth/auth.ts";
import { Capabilities } from "./capabilities/capabilities.ts";
import type { Config } from "./config.ts";
import { deriveKey, SecretBox } from "./crypto/secret-box.ts";
import { Database } from "./db/database.ts";
import { Mailer } from "./email/mailer.ts";
import { EmailOutbox } from "./email/outbox.ts";
import { EmailTemplates } from "./email/templates.ts";
import { JobQueue } from "./jobs/queue.ts";
import { Logger } from "./logger.ts";
import { Keys } from "./keys/keys.ts";
import { Entitlements } from "./plans/entitlements.ts";
import { Settings } from "./settings/settings.ts";
import { type BlobStore, createBlobStore } from "./storage/blob-store.ts";
import { Sync } from "./sync/sync.ts";
import { type Hub, LocalHub, ValkeyHub } from "./realtime/hub.ts";
import { Realtime } from "./realtime/realtime.ts";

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
  blobStore: BlobStore;
  sync: Sync;
  hub: Hub;
  realtime: Realtime;
  apiKeys: ApiKeys;
  webhooks: Webhooks;
  planAdmin: PlanAdmin;
  organizations: Organizations;
  purge: AccountPurge;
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
  declare readonly blobStore: BlobStore;
  declare readonly sync: Sync;
  declare readonly hub: Hub;
  declare readonly realtime: Realtime;
  declare readonly apiKeys: ApiKeys;
  declare readonly webhooks: Webhooks;
  declare readonly planAdmin: PlanAdmin;
  declare readonly organizations: Organizations;
  declare readonly purge: AccountPurge;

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
    const mailer = new Mailer(settings, logger.child({ component: "email" }));
    const outbox = new EmailOutbox(queue, box);
    const templates = new EmailTemplates(() => settings.get("server.name"));

    // Accounts and the public description of this server
    const auth = await createAuth({ config, db, settings, outbox, templates });
    const capabilities = new Capabilities(settings);
    const entitlements = new Entitlements(db);
    const accounts = new Accounts(db, auth, audit);

    // Encryption keys and devices
    const keys = await Keys.create(db, auth, audit, config.masterKey);

    // Encrypted sync data
    const blobStore = await createBlobStore(config);
    const sync = new Sync(db, entitlements, blobStore);

    // Live updates, fanned out through Valkey when there's more than one node
    const hub = config.env.VALKEY_URL
      ? new ValkeyHub(
          config.env.VALKEY_URL,
          logger.child({ component: "realtime" }),
        )
      : new LocalHub();
    const realtime = await Realtime.create(
      sync,
      hub,
      logger.child({ component: "realtime" }),
      config.masterKey,
    );

    // Administration: management API keys, webhooks, plans, organisations, account deletion
    const apiKeys = new ApiKeys(db, box, audit);
    const webhooks = new Webhooks(
      db,
      box,
      queue,
      audit,
      logger.child({ component: "webhooks" }),
      config.env.CILICA_WEBHOOKS_ALLOW_PRIVATE,
    );
    const planAdmin = new PlanAdmin(db, audit);
    const organizations = new Organizations(db, entitlements, audit);
    const purge = new AccountPurge(db, auth, blobStore, queue, audit);

    // Entitlement changes reach the affected devices at once, and subscribed services
    planAdmin.onChange(async (userIds, change) => {
      for (const userId of userIds) await realtime.entitlementsChanged(userId);
      await webhooks.emit("entitlement.changed", change);
    });

    return new Services({
      apiKeys,
      webhooks,
      planAdmin,
      organizations,
      purge,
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
      blobStore,
      sync,
      hub,
      realtime,
    });
  }

  /** Closes connections. Call after every role has stopped. */
  async close(): Promise<void> {
    await this.db.close();
  }
}
