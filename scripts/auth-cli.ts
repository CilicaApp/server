/**
 * Entry point for the Better Auth CLI (`bun run db:auth-schema`), which generates the auth tables
 * in `src/db/schema/auth.ts` from the plugins the server uses. It builds the auth instance with
 * placeholder dependencies; nothing here connects to a database or sends email.
 */
import { AuditLog } from "../src/audit/audit-log.ts";
import { createAuth } from "../src/auth/auth.ts";
import { OpaquePasswords } from "../src/auth/opaque.ts";
import { Config } from "../src/config.ts";
import { SecretBox } from "../src/crypto/secret-box.ts";
import { Database } from "../src/db/database.ts";
import { EmailOutbox } from "../src/email/outbox.ts";
import { EmailTemplates } from "../src/email/templates.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { Logger } from "../src/logger.ts";
import { PasskeyUnlock } from "../src/keys/passkeys.ts";
import { PasswordUnlock } from "../src/keys/password-unlock.ts";
import { LocalLimiter } from "../src/limits/limiter.ts";
import { Entitlements } from "../src/plans/entitlements.ts";
import { Settings } from "../src/settings/settings.ts";

// Placeholder configuration that never connects anywhere
const config = Config.load({
  NODE_ENV: "development",
  CILICA_PUBLIC_URL: "http://localhost:8080",
  CILICA_MASTER_KEY: Buffer.alloc(32).toString("base64"),
  DATABASE_URL: "postgres://localhost/unused",
});
const db = Database.open(config);
const box = await SecretBox.create(config.masterKey);
const audit = new AuditLog(db);
const settings = new Settings(db, box, audit);
const outbox = new EmailOutbox(new JobQueue(db.sql, new Logger()), box);

export const auth = await createAuth({
  config,
  db,
  settings,
  outbox,
  templates: new EmailTemplates(async () => "Cilica"),
  passkeys: new PasskeyUnlock(db, audit),
  passwords: await OpaquePasswords.create({
    db,
    box,
    limiter: new LocalLimiter(),
    settings,
    masterKey: config.masterKey,
  }),
  passwordUnlock: new PasswordUnlock(db, audit),
  entitlements: new Entitlements(db),
  onAccountCreated: async () => {},
  onSessionEnded: async () => {},
  onSignInFactorAdded: async () => {},
});
