import { Accounts } from "./account/accounts.ts";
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
import { Entitlements } from "./plans/entitlements.ts";
import { Settings } from "./settings/settings.ts";

/**
 * Every long-lived service in one place, built once at start-up and shared by all roles in the
 * process. Construction order follows dependencies; nothing here starts background work, which is
 * left to the role runners in `main.ts`.
 */
export class Services {
  private constructor(
    readonly config: Config,
    readonly logger: Logger,
    readonly db: Database,
    readonly box: SecretBox,
    readonly audit: AuditLog,
    readonly settings: Settings,
    readonly queue: JobQueue,
    readonly mailer: Mailer,
    readonly outbox: EmailOutbox,
    readonly templates: EmailTemplates,
    readonly auth: Auth,
    readonly capabilities: Capabilities,
    readonly entitlements: Entitlements,
    readonly accounts: Accounts,
  ) {}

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

    return new Services(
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
    );
  }

  /** Closes connections. Call after every role has stopped. */
  async close(): Promise<void> {
    await this.db.close();
  }
}
