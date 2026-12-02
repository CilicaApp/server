import { afterAll, describe, expect, test } from "bun:test";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { authSecrets } from "../src/auth/auth.ts";
import { SYSTEM } from "../src/audit/audit-log.ts";
import {
  job,
  remoteTask,
  runnerKey,
  serverSetting,
  twoFactor,
} from "../src/db/schema/index.ts";
import { createTestServer, uniqueEmail } from "./harness.ts";
import { random } from "./support/client-keys.ts";

// Capture everything the servers write, at the most verbose level
const lines: string[] = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  lines.push(
    typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
  );
  return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

/** The master key the other tests run with, and the one this test rotates to. */
const OLD_KEY = Buffer.alloc(32, 7).toString("base64");
const NEW_KEY = Buffer.alloc(32, 9).toString("base64");

// One server per stage of the rotation, all on the same database
const before = await createTestServer({ CILICA_LOG_LEVEL: "debug" });
const during = await createTestServer({
  CILICA_MASTER_KEY: NEW_KEY,
  CILICA_MASTER_KEY_PREVIOUS: OLD_KEY,
  CILICA_LOG_LEVEL: "debug",
});
const after = await createTestServer({
  CILICA_MASTER_KEY: NEW_KEY,
  CILICA_LOG_LEVEL: "debug",
});

afterAll(async () => {
  // Rotate back, so the files that run after this one find their values under the usual key
  const back = await createTestServer({
    CILICA_MASTER_KEY: OLD_KEY,
    CILICA_MASTER_KEY_PREVIOUS: NEW_KEY,
  });
  await back.services.reseal.run();
  await back.services.close();
  process.stdout.write = write;
  for (const server of [before, during, after]) await server.services.close();
});

/** Marker values that must survive the rotation and never reach a log line. */
const MARK = {
  setting: "MARK-setting-key-0001",
  provider: "MARK-provider-key-0002",
  runner: "MARK-runner-secret-0003",
  task: "MARK-task-key-0004",
  email: "MARK-email-body-0006",
  totp: "MARK-totp-secret-0007",
  backup: "MARK-backup-codes-0008",
};

describe("master key rotation", () => {
  test("two-factor values an earlier build labelled version 2 move onto the key's own version", async () => {
    // Labelled the way the previous build did, with the key current then (this one)
    const { services } = before;
    const secrets = await authSecrets(services.config.masterKey);
    const owner = await services.accounts.provision(
      { email: uniqueEmail(), name: "Earlier build", sendSignInLink: false },
      SYSTEM,
    );
    const labelled = {
      keys: new Map([[2, secrets.versions[0]!.value]]),
      currentVersion: 2,
    };
    const factorId = Bun.randomUUIDv7();
    await services.db.primary.insert(twoFactor).values({
      id: factorId,
      userId: owner.id,
      secret: await symmetricEncrypt({
        key: labelled,
        data: "MARK-labelled-0012",
      }),
      backupCodes: await symmetricEncrypt({
        key: labelled,
        data: "MARK-labelled-0013",
      }),
    });

    // Housekeeping re-seals it without any rotation, so the next rotation can't misread it
    await services.reseal.run();
    const [factor] = await services.db.primary
      .select()
      .from(twoFactor)
      .where(eq(twoFactor.id, factorId));
    expect(factor!.secret.startsWith(`$ba$${secrets.current}$`)).toBeTrue();
    const config = (await services.auth.$context).secretConfig;
    expect(await symmetricDecrypt({ key: config, data: factor!.secret })).toBe(
      "MARK-labelled-0012",
    );
  });

  test("every sealed value is sealed again with the new key and still opens without the old one", async () => {
    const { services } = before;
    const db = services.db.primary;

    // ---------- Sealed with the old key ---------- //

    // A secret setting, a provider key, a webhook secret and an API key signing secret
    await services.settings.set("email.apiKey", MARK.setting, SYSTEM);
    const provider = await services.aiProviders.createProvider(
      {
        kind: "anthropic",
        name: "Rotation",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: MARK.provider,
        enabled: false,
      },
      SYSTEM,
    );
    const webhook = await services.webhooks
      .create(
        { url: "https://93.184.215.14/hook", events: ["account.created"] },
        SYSTEM,
      )
      .catch(() => null);
    const account = await services.apiKeys.createServiceAccount(
      { name: "Rotation" },
      SYSTEM,
    );
    const signed = await services.apiKeys.createKey(
      account.id,
      { scopes: ["accounts:read"], requireSignature: true },
      SYSTEM,
    );

    // A runner key and a task key sealed at rest, as the runner and task code seal them
    const runnerId = Bun.randomUUIDv7();
    await db.insert(runnerKey).values({
      id: runnerId,
      keyId: Bun.randomUUIDv7().replace(/-/g, "").slice(0, 16),
      encPk: random(32),
      signPk: random(32),
      sealedSecret: await services.box.seal(
        MARK.runner,
        `runner-key:${runnerId}`,
      ),
    });
    const owner = await services.accounts.provision(
      { email: uniqueEmail(), name: "Owner", sendSignInLink: false },
      SYSTEM,
    );
    const taskId = Bun.randomUUIDv7();
    await db.insert(remoteTask).values({
      id: taskId,
      userId: owner.id,
      runnerKeyId: runnerId,
      sealedKey: await services.box.seal(
        MARK.task,
        `remote-task-key:${taskId}`,
      ),
      keyEpoch: 0,
      scopeTag: random(32),
      schedule: { kind: "daily", time: "09:00" } as never,
      timeZone: "UTC",
      nextRunAt: new Date(Date.now() + 86_400_000),
    });
    await db
      .update(runnerKey)
      .set({ retiredAt: new Date() })
      .where(eq(runnerKey.id, runnerId));

    // An email waiting in the outbox
    await services.outbox.send({
      to: uniqueEmail(),
      subject: "Rotation",
      text: MARK.email,
    });

    // Two-factor secrets: one from before secrets had versions (bare), one with a version
    const oldSecrets = await authSecrets(services.config.masterKey);
    const config = (await services.auth.$context).secretConfig;
    const factorId = Bun.randomUUIDv7();
    await db.insert(twoFactor).values({
      id: factorId,
      userId: owner.id,
      secret: await symmetricEncrypt({
        key: oldSecrets.legacy,
        data: MARK.totp,
      }),
      backupCodes: await symmetricEncrypt({ key: config, data: MARK.backup }),
    });

    // ---------- Rotated: the new key, the old one still there ---------- //

    const first = await during.services.reseal.run();
    expect(first.failed).toBe(0);
    expect(first.resealed).toBeGreaterThanOrEqual(webhook ? 11 : 10);

    // Nothing is left sealed with the old key, and a second pass has nothing to do
    const [setting] = await db
      .select({ sealed: serverSetting.sealed })
      .from(serverSetting)
      .where(eq(serverSetting.key, "email.apiKey"));
    expect(
      setting!.sealed!.startsWith(during.services.box.currentPrefix),
    ).toBeTrue();
    expect((await during.services.reseal.run()).resealed).toBe(0);

    // ---------- The old key removed ---------- //

    const now = after.services;
    expect(await now.settings.get("email.apiKey")).toBe(MARK.setting);
    const providers = await now.aiProviders.list();
    expect(
      providers.providers.find((row) => row.id === provider.id)?.keyLast4,
    ).toBe(MARK.provider.slice(-4));
    if (webhook) {
      const [row] = await now.db
        .sql`select secret from webhook_endpoint where id = ${webhook.id}`;
      expect(await now.box.open(row.secret, `webhook:${webhook.id}`)).toBe(
        webhook.secret,
      );
    }
    const caller = await now.apiKeys.verify(signed.key, undefined);
    expect(caller.signingSecret).toBe(signed.signingSecret!);
    expect(
      await now.box.open(
        (
          await db.select().from(runnerKey).where(eq(runnerKey.id, runnerId))
        )[0]!.sealedSecret,
        `runner-key:${runnerId}`,
      ),
    ).toBe(MARK.runner);
    const [task] = await db
      .select()
      .from(remoteTask)
      .where(eq(remoteTask.id, taskId));
    expect(await now.remoteTasks.sealedKey(taskId, task!.sealedKey)).toBe(
      MARK.task,
    );
    const emails = await db
      .select()
      .from(job)
      .where(eq(job.queue, "email.send"));
    const opened = await Promise.all(
      emails.map((row) =>
        now.box.open((row.payload as { sealed: string }).sealed, "job:email"),
      ),
    );
    expect(opened.some((email) => email.includes(MARK.email))).toBeTrue();
    const nowConfig = (await now.auth.$context).secretConfig;
    const [factor] = await db
      .select()
      .from(twoFactor)
      .where(eq(twoFactor.id, factorId));
    expect(
      await symmetricDecrypt({ key: nowConfig, data: factor!.secret }),
    ).toBe(MARK.totp);
    expect(
      await symmetricDecrypt({ key: nowConfig, data: factor!.backupCodes }),
    ).toBe(MARK.backup);

    // No marker reached a log line
    const output = lines.join("");
    for (const marker of Object.values(MARK))
      expect(output).not.toContain(marker);
  });

  test("a value neither key opens is reported and left as it is", async () => {
    // A provider key sealed with some other server's key
    const stranger = await createTestServer({
      CILICA_MASTER_KEY: Buffer.alloc(32, 3).toString("base64"),
    });
    const provider = await stranger.services.aiProviders.createProvider(
      {
        kind: "anthropic",
        name: "Stranger",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "MARK-stranger-key-0009",
        enabled: false,
      },
      SYSTEM,
    );
    const sealedBefore = await stranger.services.db
      .sql`select api_key from ai_provider where id = ${provider.id}`;
    await stranger.services.close();

    const result = await during.services.reseal.run();
    expect(result.failed).toBe(1);
    const sealedAfter = await during.services.db
      .sql`select api_key from ai_provider where id = ${provider.id}`;
    expect(sealedAfter[0].api_key).toBe(sealedBefore[0].api_key);
    expect(lines.join("")).not.toContain("MARK-stranger-key-0009");
    await during.services.db
      .sql`delete from ai_provider where id = ${provider.id}`;
  });
});
